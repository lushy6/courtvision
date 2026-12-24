//! Bit-exact port of packages/core/src/rng.ts (mix32, FNV-1a string hash, deriveSeed, sfc32 Rng).
//! All arithmetic is wrapping u32 / IEEE f64, matching the JS Math.imul / >>> semantics.

/// JS ToUint32: truncate toward zero, wrap modulo 2^32; NaN and +-Infinity map to 0.
pub fn to_u32(x: f64) -> u32 {
    if !x.is_finite() {
        return 0;
    }
    (x.trunc().rem_euclid(4294967296.0)) as u32
}

pub fn mix32(x: u32) -> u32 {
    let mut h = x;
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    h
}

/// FNV-1a over UTF-16 code units (JS charCodeAt).
pub fn hash_string(s: &str) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for unit in s.encode_utf16() {
        h ^= unit as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

pub enum SeedPart<'a> {
    Num(f64),
    Str(&'a str),
}

pub fn derive_seed(root: f64, parts: &[SeedPart]) -> u32 {
    let mut h = mix32(to_u32(root));
    for p in parts {
        let v = match p {
            SeedPart::Num(n) => to_u32(*n),
            SeedPart::Str(s) => hash_string(s),
        };
        let mixed = v
            .wrapping_add(0x9e37_79b9)
            .wrapping_add(h << 6)
            .wrapping_add(h >> 2);
        h = mix32(h ^ mixed);
    }
    h
}

#[derive(Clone)]
pub struct Rng {
    a: u32,
    b: u32,
    c: u32,
    d: u32,
}

impl Rng {
    pub fn new(seed: f64) -> Self {
        let s = to_u32(seed);
        let mut r = Rng {
            a: mix32(s ^ 0x9e37_79b9),
            b: mix32(s ^ 0x243f_6a88),
            c: mix32(s ^ 0xb7e1_5162),
            d: 1,
        };
        for _ in 0..12 {
            r.next_u32();
        }
        r
    }

    pub fn next_u32(&mut self) -> u32 {
        let t = self.a.wrapping_add(self.b).wrapping_add(self.d);
        self.d = self.d.wrapping_add(1);
        self.a = self.b ^ (self.b >> 9);
        self.b = self.c.wrapping_add(self.c << 3);
        self.c = self.c.rotate_left(21);
        self.c = self.c.wrapping_add(t);
        t
    }

    pub fn next_float(&mut self) -> f64 {
        self.next_u32() as f64 / 4294967296.0
    }

    pub fn next_int(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (self.next_float() * (hi - lo + 1.0)).floor()
    }

    pub fn chance(&mut self, p: f64) -> bool {
        self.next_float() < p
    }

    pub fn weighted_index(&mut self, weights: &[f64]) -> Result<usize, &'static str> {
        let mut total = 0.0;
        for w in weights {
            total += w;
        }
        if !(total > 0.0) {
            return Err("weightedIndex: weights must sum to a positive number");
        }
        let mut r = self.next_float() * total;
        for (i, &w) in weights.iter().enumerate() {
            if w <= 0.0 {
                continue;
            }
            r -= w;
            if r < 0.0 {
                return Ok(i);
            }
        }
        for i in (0..weights.len()).rev() {
            if weights[i] > 0.0 {
                return Ok(i);
            }
        }
        Ok(weights.len().saturating_sub(1))
    }

    pub fn next_normal(&mut self, mean: f64, sd: f64) -> f64 {
        let mut s = 0.0;
        for _ in 0..12 {
            s += self.next_float();
        }
        mean + (s - 6.0) * sd
    }
}
