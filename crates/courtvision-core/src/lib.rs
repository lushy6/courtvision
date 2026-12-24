use napi::bindgen_prelude::*;
use napi_derive::napi;

pub mod rng;

/// Bridge smoke test: proves the native addon loads and round-trips a value.
#[napi]
pub fn rust_core_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[napi(js_name = "mix32")]
pub fn js_mix32(x: f64) -> u32 {
    rng::mix32(rng::to_u32(x))
}

/// parts: numbers or strings, exactly like deriveSeed(root, ...parts).
#[napi(js_name = "deriveSeed")]
pub fn js_derive_seed(root: f64, parts: Vec<Either<f64, String>>) -> u32 {
    let owned: Vec<rng::SeedPart> = parts
        .iter()
        .map(|p| match p {
            Either::A(n) => rng::SeedPart::Num(*n),
            Either::B(s) => rng::SeedPart::Str(s.as_str()),
        })
        .collect();
    rng::derive_seed(root, &owned)
}

#[napi(js_name = "RustRng")]
pub struct JsRng {
    inner: rng::Rng,
}

#[napi]
impl JsRng {
    #[napi(constructor)]
    pub fn new(seed: f64) -> Self {
        JsRng { inner: rng::Rng::new(seed) }
    }
    #[napi]
    pub fn next_u32(&mut self) -> u32 {
        self.inner.next_u32()
    }
    #[napi]
    pub fn next_float(&mut self) -> f64 {
        self.inner.next_float()
    }
    #[napi]
    pub fn next_int(&mut self, lo: f64, hi: f64) -> f64 {
        self.inner.next_int(lo, hi)
    }
    #[napi]
    pub fn chance(&mut self, p: f64) -> bool {
        self.inner.chance(p)
    }
    #[napi]
    pub fn weighted_index(&mut self, weights: Vec<f64>) -> Result<u32> {
        self.inner.weighted_index(&weights).map(|i| i as u32).map_err(Error::from_reason)
    }
    #[napi]
    pub fn next_normal(&mut self, mean: f64, sd: f64) -> f64 {
        self.inner.next_normal(mean, sd)
    }
}

/// Bulk draw: n floats in one interop call (amortizes the JS<->Rust boundary).
#[napi]
pub fn rng_floats(seed: f64, n: u32) -> Vec<f64> {
    let mut r = rng::Rng::new(seed);
    (0..n).map(|_| r.next_float()).collect()
}
