Dataset: 60,000 records, seed 20261127, keySpace 900, 20 B payload; memory 2 MB, handles 8 (fan-in 6) — only the chunking strategy changes.

| chunking | runs | records/run | merge layers | write amplification | peak est. memory | stable | identical to (key, arrival) reference |
|---|---:|---:|---:|---:|---:|---|---|
| auto-fit | 7 | 8571 | 2 | 2.769× | 1.8 MB (limit 1.8 MB) | yes | yes |
| fixed 500 | 120 | 500 | 3 | 3.769× | 0.1 MB (limit 1.8 MB) | yes | yes |
| fixed 2000 | 30 | 2000 | 2 | 2.769× | 0.39 MB (limit 1.8 MB) | yes | yes |
| fixed 8000 | 8 | 7500 | 2 | 2.769× | 1.55 MB (limit 1.8 MB) | yes | yes |
| fixed 40000 | — | — | — | — | — | — | failed at generate-runs: chunk-exceeds-memory-budget |
