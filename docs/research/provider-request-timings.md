# Provider request timing samples

- **Scope:** live request timings for the Daytona, Blaxel and InstaBox REST adapters, recorded to document the margin each request deadline keeps over the slowest call seen. A sample shows that margin; it never proves a limit right, because a short run cannot show provisioning queueing, cold starts or account limits.
- **Method:** a probe script kept outside the repository drove the branch's adapters through a timing `fetch`. Times are request start to response headers unless stated otherwise. Every sandbox was deleted afterwards and read back as 404. No key, account detail or sandbox id was recorded.
- **Date sampled:** 2026-12-31 UTC.

## Request timing samples (2026-12-31)

**Method:** Daytona and Blaxel ran 8 sandboxes each, created with some overlap. InstaBox ran three separate runs, because its free plan allows 1 sandbox at a time and 3 starts a minute; InstaBox counts and slowest values are combined over the runs, and the per-run medians are listed instead of a combined median, which the runs do not define. InstaBox request kinds that a single run covered only once are marked as single calls.

### Daytona

| Request kind                                  | Count | Median   | Slowest   |
| --------------------------------------------- | ----- | -------- | --------- |
| Create POST                                   | 8     | 1,147 ms | 2,607 ms  |
| Session create end to end                     | 6     | 1,123 ms | 1,974 ms  |
| DELETE sandbox                                | 8     | 493 ms   | 852 ms    |
| GET sandbox after delete (404)                | 8     | 814 ms   | 878 ms    |
| Signed preview URL                            | 6     | 479 ms   | 494 ms    |
| Public preview URL                            | 1     | 474 ms   | 474 ms    |
| Last-activity                                 | 6     | 477 ms   | 486 ms    |
| TTL                                           | 6     | 495 ms   | 526 ms    |
| Process execute                               | 53    | 281 ms   | 1,137 ms  |
| Process session create                        | 8     | 273 ms   | 300 ms    |
| Session exec                                  | 8     | 264 ms   | 294 ms    |
| Session command GET                           | 20    | 267 ms   | 836 ms    |
| Session DELETE                                | 8     | 377 ms   | 1,428 ms  |
| Bulk upload                                   | 7     | 738 ms   | 2,658 ms  |
| Bulk download                                 | 15    | 269 ms   | 1,000 ms  |
| Folder                                        | 7     | 265 ms   | 304 ms    |
| Whole operation, read 64 KiB (body included)  | 6     | 1,118 ms | 2,711 ms  |
| Whole operation, write 64 KiB (body included) | 6     | 1,004 ms | 1,487 ms  |
| Whole operation, read 6 MiB (body included)   | 1     |          | 10,735 ms |
| Whole operation, write 6 MiB (body included)  | 1     |          | 2,967 ms  |

**Notes:** the slowest control-plane call was the create POST at 2,607 ms and the slowest toolbox call a session DELETE at 1,428 ms. The 6 MiB whole-operation rows are single samples and say nothing about a median. The public preview URL has a single sample.

#### Daytona second run (2026-12-31, about 20:06 UTC, slower connection)

A repeat of the file-download samples on a slower connection than the first run. The 6 MiB rows are failures: the then-current code cut the whole download at the 60 s toolbox request deadline, body included, although response headers had already arrived within about 265 ms. One of the three 6 MiB reads ran beside other work; two ran alone.

| Request kind                                | Count         | Median    | Slowest                            |
| ------------------------------------------- | ------------- | --------- | ---------------------------------- |
| Whole operation, read 1 MiB (body included) | 3             | 13,171 ms | 23,411 ms                          |
| Whole operation, read 6 MiB (body included) | 3, all failed |           | client-side 408 at about 60,000 ms |

**Notes:** download time varied widely between runs: the first run's single 6 MiB read took 10,735 ms, while all three 6 MiB reads here outran the 60 s deadline. At the slowest rate seen here (1 MiB in 23,411 ms), the permitted 25 MiB takes about 585 s, which is why the file download now carries a 600 s deadline of its own.

### Blaxel

| Request kind                                  | Count | Median   | Slowest  |
| --------------------------------------------- | ----- | -------- | -------- |
| Create POST                                   | 8     | 1,195 ms | 2,199 ms |
| Session create                                | 6     | 1,248 ms | 2,202 ms |
| DELETE sandbox (repeat deletes included)      | 16    | 99 ms    | 2,059 ms |
| GET sandbox                                   | 6     | 68 ms    | 125 ms   |
| PUT sandbox (TTL)                             | 6     | 124 ms   | 204 ms   |
| Preview GET (404 before create)               | 7     | 506 ms   | 3,228 ms |
| Preview create                                | 6     | 802 ms   | 1,455 ms |
| Preview token                                 | 6     | 783 ms   | 796 ms   |
| Signed preview end to end                     | 6     | 2,080 ms | 5,443 ms |
| POST /process                                 | 55    | 214 ms   | 1,357 ms |
| GET /process/{id}                             | 23    | 209 ms   | 596 ms   |
| Process kill                                  | 2     |          | 459 ms   |
| Filesystem PUT                                | 6     | 329 ms   | 451 ms   |
| Filesystem GET                                | 7     | 222 ms   | 829 ms   |
| Multipart initiate                            | 1     |          | 201 ms   |
| Multipart part                                | 2     |          | 1,597 ms |
| Multipart complete                            | 1     |          | 208 ms   |
| Whole operation, read 64 KiB (body included)  | 6     | 1,226 ms | 1,297 ms |
| Whole operation, write 64 KiB (body included) | 6     | 329 ms   | 451 ms   |
| Whole operation, read 6 MiB (body included)   | 1     |          | 9,691 ms |
| Whole operation, write 6 MiB (body included)  | 1     |          | 2,015 ms |

**Notes:** the edge 504 path was never hit, so the create gateway poll budget is not measured. Blaxel refuses a public preview on port 8080, which its sandbox API reserves. In the one delete followed closely, the record read `DELETING`, then `TERMINATED` after about 3.3 s, and later 404. The multipart rows with fewer than 6 samples, and the process kill with 2, say little beyond the slowest value listed. A multipart abort was never made, because no multipart upload failed.

### InstaBox

Counts and slowest values combine the three runs; the per-run medians are listed where the runs define them.

| Request kind                                 | Count | Per-run medians                | Slowest   |
| -------------------------------------------- | ----- | ------------------------------ | --------- |
| Create POST accepted (202)                   | 10    | 218 ms, 242 ms, 693 ms (1)     | 859 ms    |
| Session create end to end                    | 7     | 6,603 ms (n=3), 7,100 ms (n=4) | 10,960 ms |
| Session delete end to end                    | 7     | 3,408 ms, 3,016 ms             | 4,483 ms  |
| Operation GET                                | 90    | 196 ms, 194 ms, 205 ms         | 331 ms    |
| Machine GET                                  | 7     | 192 ms, 193 ms                 | 268 ms    |
| DELETE accepted (202)                        | 9     | 209 ms, 200 ms, 218 ms (1)     | 591 ms    |
| DELETE refused with 409 (create active)      | 4     | 603 ms, 214 ms (1), 641 ms (1) | 641 ms    |
| Exec POST                                    | 34    | 1,764 ms, 1,862 ms             | 2,100 ms  |
| Port expose                                  | 8     | 216 ms, 208 ms                 | 226 ms    |
| Activity lease PUT                           | 14    | 211 ms, 210 ms                 | 242 ms    |
| File PUT                                     | 8     | 2,850 ms, 3,006 ms             | 4,194 ms  |
| File content GET                             | 8     | 1,895 ms, 1,981 ms             | 2,289 ms  |
| Whole operation, read 6 MiB (body included)  | 1     |                                | 24,072 ms |
| Whole operation, write 6 MiB (body included) | 1     |                                | 4,216 ms  |

The per-run median column marks `(1)` where a run contributed a single call, so that call is its own median.

**Notes:** with this branch's code, both cancelled creates met one live 409 on delete, waited the create operation out and settled (found 1, deleted 1): 2 samples of the 409 wait in total. The wait's length was not timed separately, so the delete conflict wait budget has no direct duration sample; the closest evidence is the boot it covers, whose session create ran to 10,960 ms end to end at the slowest. The free plan's single sandbox forces the one-at-a-time creation cadence, so the InstaBox counts are smaller and the runs cannot show concurrent-boot behaviour.

## Concurrent provider run (2027-01-01)

**Method:** the repository's own network smoke (`bun run smoke:network <provider>`, `scripts/smoke-provider-network.ts`) recorded its whole-operation 6 MiB file read and write times, body included. All five provider checks ran at the same time on one home connection, so concurrent load inflates every number: read the table as a worst-case picture of one loaded connection, not as independent per-provider medians. One sample per cell, far fewer than the six the standards ask for, and no per-request breakdown was recorded. The SHA-256 comparison matched on every read. The Smol Machines sample joins the 2026-12-28 samples in `docs/research/smolmachines-sandbox.md`.

| Request kind       | Daytona   | Blaxel    | InstaBox  | Smol Machines |
| ------------------ | --------- | --------- | --------- | ------------- |
| Read 6 MiB, whole  | 13,926 ms | 32,296 ms | 17,317 ms | 23,883 ms     |
| Write 6 MiB, whole | 3,482 ms  | 2,945 ms  | 4,096 ms  | 5,989 ms      |

**Notes:** earlier Blaxel 6 MiB reads the same day took 9.3 to 14.8 s, but their count was not recorded, so the concurrent 32,296 ms read is the slowest rate of this concurrent run, about 190 KiB/s, not the slowest recorded anywhere: Daytona's 1 MiB read in its 2026-12-31 second run above ran at about 45 KiB/s, which that section's own 600 s download deadline covers. At the concurrent rate a 25 MiB read needs about 135 s and a 64 MiB archive about 344 s. A boat.dev sample does exist, earlier than this run: the 2 MiB signed upload recorded in `docs/research/boat-sandbox.md` (2026-12-28) took 10,491 ms, about 195 KiB/s, slower than the 256 KiB/s boat.dev's transfer budget assumed, which puts a 25 MiB upload at about 131 s against the 130 s that budget allowed. boat.dev now assumes 128 KiB/s, below both samples.
