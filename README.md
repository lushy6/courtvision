# CourtVision

A basketball front-office and coaching sim: run a franchise through trades, contracts and the salary
cap, the draft, player development, and a possession-level game engine.

TypeScript monorepo (Next.js web app, Fastify + SQLite server, Electron desktop shell) with a small Rust core.

## This is a public copy

The league is **fictional**. Team nicknames, players, coaches, ratings, contracts and artwork are
invented; city names are kept because the code keys on them. This project is not affiliated with or
endorsed by any sports league or team.

Real-season data, photos and logos from the private project are not included. Because of that, tests
that assert real-season facts (specific players, traded picks, award and franchise history) were removed
or are marked skipped.

## Run

Needs Node 22.12+.

```sh
npm install
npm run server                          # API on http://127.0.0.1:4000
npm run dev -w @nba/web                 # web app on http://127.0.0.1:3000
```

The league file is committed; `npm run league` regenerates it (deterministic).

## Test

```sh
npm run typecheck
npm test                                # PERF=1 npm test also enforces the wall-clock speed budget
```
