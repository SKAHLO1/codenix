# Cart fixture

`src/cart.ts` contains a deliberate defect: removing the last item keeps the old total and badge. Do not fix it here.

| File | Total after last removal | Badge |
|---|---|---|
| `src/cart.ts` | stale | stale |
| `revisions/partial.ts` | 0 | stale |
| `revisions/fixed.ts` | 0 | 0 |

`test/cart.test.ts` is the project's existing suite. It passes despite the defect.
