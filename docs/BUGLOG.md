# Bug log

Real problems met while building: symptom, cause, fix.

| Date | Symptom | Cause | Fix |
|---|---|---|---|
| 25 Dec | Plan required a 32-character webhook secret; the organisers' secret is shorter, so the live server would not have started | One length rule applied to both secrets | 32+ only for the JWT secret; found in plan review, covered by a test |
| 25 Dec | A token naming another algorithm (HS512) got a 500 instead of 401 | `@fastify/jwt` passes some `fast-jwt` errors through without an HTTP status | The auth hook turns every verify failure into 401; found by reading the plugin source, confirmed against the plugin, covered by a test |
| 25 Dec | A request that stopped halfway was never timed out, and shutdown then failed | Fastify turns Node's request timeout off by default; setting only `requestTimeout` then left stalled bodies on the 60 s headers limit, and `server.close()` stops timeout checks | Set both limits, and cut open connections 5 s into shutdown; covered by tests |
| 25 Dec | Some errors came back as `{error,message,statusCode}`, not our format | Fastify answers broken requests, timeouts and requests during shutdown itself, outside the error handler | Own `clientErrorHandler`, and our own 503 while draining; covered by tests |
| 25 Dec | `npm test` ran test files belonging to third-party code kept in the folder | Vitest searches the whole project by default | `vitest.config.ts` limits it to `test/` |
| 25 Dec | `/docs` showed no example for the status change body | An example attached to the whole object was dropped from the generated document | Put the examples on the fields; covered by a test |
| 25 Dec | Half an emoji in an item name or cancel reason gave 500 | The database refuses a lone surrogate in JSON; we only handled the NUL errors | Check the text on the way in; covered by tests |
| 25 Dec | The same key with a changed body could replay the first order | The hash was taken after unknown fields were dropped | Hash the body as sent, with sorted keys; covered by tests |
| 25 Dec | With a frozen database, requests were never answered | All query timeouts were enforced by the database itself | `query_timeout` on the pool, and close the connection rather than roll back; covered by tests through a proxy |
| 25 Dec | Killing the database under load gave a few 500s | A connection that dies between two statements fails with a message we did not treat as "unavailable" | Added it; covered by a test |
| 25 Dec | A rider could keep pinging and stay offline in the database | Only the ping that added them to the Redis index wrote to the database; if that write failed, no later ping was "new" | A separate set of riders the database knows about, joined only after the write; covered by a test that fails the write once |
| 25 Dec | A rider who had gone silent could still be offered an order | The list of nearby riders was read once per restaurant in a pass, and a pass can take long | Ask again who is still pinging before each offer; covered by a test that ages the rider mid-pass |
| 25 Dec | A rider could ping and stay offline after the server was killed mid-sweep | The sweep marks the database first and clears Redis second; stopped in between, the rider stayed listed as known online, so no ping wrote again | Each sweep forgets riders the database has offline; covered by a test, and checked by killing a real server mid-sweep |
| 25 Dec | A tracking stream still opening when shutdown began stayed open until connections were cut | Shutdown ended only the streams already sending | Refuse a stream that finishes opening after shutdown began; found by reading, covered by a test |
