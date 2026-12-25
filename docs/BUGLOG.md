# Bug log

Real problems met while building: symptom, cause, fix.

| Date | Symptom | Cause | Fix |
|---|---|---|---|
| 25 Dec | Plan required a 32-character webhook secret; the organisers' secret is shorter, so the live server would not have started | One length rule applied to both secrets | 32+ only for the JWT secret; found in plan review, covered by a test |
| 25 Dec | A token naming another algorithm (HS512) got a 500 instead of 401 | `@fastify/jwt` passes some `fast-jwt` errors through without an HTTP status | The auth hook turns every verify failure into 401; found by reading the plugin source, confirmed against the plugin, covered by a test |
| 25 Dec | `npm test` ran test files belonging to third-party code kept in the folder | Vitest searches the whole project by default | `vitest.config.ts` limits it to `test/` |
