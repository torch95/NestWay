// Minimal cross-runtime global declarations for ES2023-only typechecking of @nestway/engine.
// Both globals are natively available in Node 20+, Deno, Bun, and modern browsers.
// Intentionally excluded from apps/web and root tsconfig.json to avoid conflicting with lib.dom.d.ts.
declare function structuredClone<T>(value: T): T;
declare const performance: { now(): number };
