# Validation results

Validated on macOS arm64 with Go 1.27.1 on 2026-10-11. These short runs verify the harness and provide preliminary timings; use more samples for performance conclusions.

- `go test ./...`, `go vet ./...`, and `sh -n bench/run.sh` passed.
- Rust versus itself: all 24 scenarios passed at 250 and 2000 tabs, 3 measured runs and 1 warmup per binary.
- `bench/run.sh`: built Rust, Go, and the harness and completed both sizes. Missing TS binaries were skipped at that point.
- The Bun binary appeared later; the full available set was rerun directly as recorded below.
- Missing binaries and explicit `-ref` selection were exercised. Intentional `/usr/bin/false` mismatches exited 1, printed diffs, retained timings and wrote all raw samples.
- `scriptc` and Bun AOT were unavailable at completion.

## 250 tabs (74.1 KiB), reference: rust

5 measured runs, 1 warmup iterations. Times include process startup, socket exchange and output capture.

| Scenario | rust median (ms) | speedup vs rust | go median (ms) | speedup vs rust | bun-bytecode median (ms) | speedup vs rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `--version` | 3.677 | 1.00x | 4.289 | 0.86x | 11.000 | 0.33x |
| `--help` | 3.777 | 1.00x | 4.020 | 0.94x | 10.832 | 0.35x |
| `list` | 4.654 | 1.00x | 5.488 | 0.85x | 14.996 | 0.31x |
| `list --json` | 5.132 | 1.00x | 6.013 | 0.85x | 18.523 | 0.28x |
| `switch 2` | 4.431 | 1.00x | 5.792 | 0.77x | 15.357 | 0.29x |
| `close 2 4 --json` | 5.479 | 1.00x | 6.676 | 0.82x | 15.080 | 0.36x |
| `groups --json` | 4.336 | 1.00x | 5.306 | 0.82x | 13.791 | 0.31x |
| `status` | 4.175 | 1.00x | 5.295 | 0.79x | 12.337 | 0.34x |
| `list --mru` | 4.713 | 1.00x | 5.467 | 0.86x | 14.556 | 0.32x |
| `switch 2 --focus` | 4.293 | 1.00x | 5.185 | 0.83x | 14.442 | 0.30x |
| `switch 2 --mru` | 4.998 | 1.00x | 5.598 | 0.89x | 14.334 | 0.35x |
| `switch 2 --id` | 4.633 | 1.00x | 5.521 | 0.84x | 15.131 | 0.31x |
| `switch accounts.example.com` | 4.743 | 1.00x | 6.149 | 0.77x | 16.499 | 0.29x |
| `status --json` | 4.173 | 1.00x | 5.249 | 0.79x | 13.046 | 0.32x |
| `pin 3 --json` | 5.371 | 1.00x | 6.642 | 0.81x | 18.226 | 0.29x |
| `unpin 2 --json` | 5.387 | 1.00x | 7.080 | 0.76x | 17.574 | 0.31x |
| `mute 2 --json` | 5.647 | 1.00x | 6.541 | 0.86x | 17.471 | 0.32x |
| `unmute 2 --json` | 5.499 | 1.00x | 6.870 | 0.80x | 16.599 | 0.33x |
| `move 2 --window 2 --index 0 --json` | 5.258 | 1.00x | 6.916 | 0.76x | 16.627 | 0.32x |
| `group Bench 2 4 --color cyan --json` | 5.183 | 1.00x | 6.582 | 0.79x | 16.315 | 0.32x |
| `group --add Work 2 --json` | 5.075 | 1.00x | 6.711 | 0.76x | 15.784 | 0.32x |
| `update-group Work --title Updated --collapsed --json` | 4.754 | 1.00x | 6.805 | 0.70x | 16.600 | 0.29x |
| `ungroup 4 --json` | 5.364 | 1.00x | 6.973 | 0.77x | 16.097 | 0.33x |
| `move-group Work --index 0 --json` | 5.205 | 1.00x | 6.240 | 0.83x | 15.554 | 0.33x |

Correctness (exit code, stdout, stderr; includes warmups and every measured run):

| Scenario | rust | go | bun-bytecode |
| --- | --- | --- | --- |
| `--version` | PASS | PASS | PASS |
| `--help` | PASS | PASS | PASS |
| `list` | PASS | PASS | PASS |
| `list --json` | PASS | PASS | PASS |
| `switch 2` | PASS | PASS | PASS |
| `close 2 4 --json` | PASS | PASS | PASS |
| `groups --json` | PASS | PASS | PASS |
| `status` | PASS | PASS | PASS |
| `list --mru` | PASS | PASS | PASS |
| `switch 2 --focus` | PASS | PASS | PASS |
| `switch 2 --mru` | PASS | PASS | PASS |
| `switch 2 --id` | PASS | PASS | PASS |
| `switch accounts.example.com` | PASS | PASS | PASS |
| `status --json` | PASS | PASS | PASS |
| `pin 3 --json` | PASS | PASS | PASS |
| `unpin 2 --json` | PASS | PASS | PASS |
| `mute 2 --json` | PASS | PASS | PASS |
| `unmute 2 --json` | PASS | PASS | PASS |
| `move 2 --window 2 --index 0 --json` | PASS | PASS | PASS |
| `group Bench 2 4 --color cyan --json` | PASS | PASS | PASS |
| `group --add Work 2 --json` | PASS | PASS | PASS |
| `update-group Work --title Updated --collapsed --json` | PASS | PASS | PASS |
| `ungroup 4 --json` | PASS | PASS | PASS |
| `move-group Work --index 0 --json` | PASS | PASS | PASS |

| Binary | File size (bytes) | Peak RSS, list --json (bytes) |
| --- | ---: | ---: |
| rust | 800720 | 3801088 |
| go | 2710546 | 7585792 |
| bun-bytecode | 72942962 | 30916608 |

Timing details (ms):

| Scenario | Binary | min | median | mean | p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| `--version` | rust | 3.377 | 3.677 | 3.713 | 3.985 |
| `--version` | go | 3.964 | 4.289 | 4.363 | 4.978 |
| `--version` | bun-bytecode | 9.927 | 11.000 | 11.238 | 12.949 |
| `--help` | rust | 3.521 | 3.777 | 3.765 | 3.978 |
| `--help` | go | 3.924 | 4.020 | 4.200 | 4.532 |
| `--help` | bun-bytecode | 10.305 | 10.832 | 10.795 | 11.112 |
| `list` | rust | 4.176 | 4.654 | 5.716 | 8.393 |
| `list` | go | 5.404 | 5.488 | 5.546 | 5.905 |
| `list` | bun-bytecode | 14.255 | 14.996 | 14.959 | 15.494 |
| `list --json` | rust | 4.784 | 5.132 | 5.205 | 5.579 |
| `list --json` | go | 5.523 | 6.013 | 6.556 | 9.029 |
| `list --json` | bun-bytecode | 18.092 | 18.523 | 18.488 | 18.822 |
| `switch 2` | rust | 4.247 | 4.431 | 4.509 | 4.763 |
| `switch 2` | go | 5.238 | 5.792 | 5.705 | 5.968 |
| `switch 2` | bun-bytecode | 14.272 | 15.357 | 15.695 | 17.534 |
| `close 2 4 --json` | rust | 4.494 | 5.479 | 5.235 | 5.929 |
| `close 2 4 --json` | go | 6.124 | 6.676 | 7.588 | 10.770 |
| `close 2 4 --json` | bun-bytecode | 14.819 | 15.080 | 15.612 | 17.252 |
| `groups --json` | rust | 4.203 | 4.336 | 4.329 | 4.460 |
| `groups --json` | go | 4.646 | 5.306 | 5.194 | 5.570 |
| `groups --json` | bun-bytecode | 13.711 | 13.791 | 13.935 | 14.291 |
| `status` | rust | 3.931 | 4.175 | 4.546 | 5.982 |
| `status` | go | 4.352 | 5.295 | 5.418 | 7.176 |
| `status` | bun-bytecode | 11.442 | 12.337 | 12.609 | 14.518 |
| `list --mru` | rust | 4.129 | 4.713 | 4.621 | 4.938 |
| `list --mru` | go | 4.858 | 5.467 | 5.491 | 6.196 |
| `list --mru` | bun-bytecode | 13.785 | 14.556 | 14.516 | 15.497 |
| `switch 2 --focus` | rust | 3.783 | 4.293 | 5.423 | 10.215 |
| `switch 2 --focus` | go | 4.709 | 5.185 | 5.211 | 5.588 |
| `switch 2 --focus` | bun-bytecode | 13.920 | 14.442 | 14.343 | 14.704 |
| `switch 2 --mru` | rust | 4.554 | 4.998 | 4.946 | 5.368 |
| `switch 2 --mru` | go | 5.173 | 5.598 | 5.524 | 5.887 |
| `switch 2 --mru` | bun-bytecode | 14.275 | 14.334 | 14.576 | 15.111 |
| `switch 2 --id` | rust | 4.386 | 4.633 | 4.701 | 5.204 |
| `switch 2 --id` | go | 5.032 | 5.521 | 5.546 | 6.090 |
| `switch 2 --id` | bun-bytecode | 15.004 | 15.131 | 15.273 | 15.757 |
| `switch accounts.example.com` | rust | 4.592 | 4.743 | 4.941 | 5.737 |
| `switch accounts.example.com` | go | 5.729 | 6.149 | 6.569 | 8.928 |
| `switch accounts.example.com` | bun-bytecode | 15.706 | 16.499 | 17.191 | 19.852 |
| `status --json` | rust | 3.900 | 4.173 | 4.119 | 4.233 |
| `status --json` | go | 4.767 | 5.249 | 5.487 | 6.997 |
| `status --json` | bun-bytecode | 12.811 | 13.046 | 14.732 | 21.517 |
| `pin 3 --json` | rust | 4.984 | 5.371 | 5.276 | 5.660 |
| `pin 3 --json` | go | 6.268 | 6.642 | 6.713 | 7.294 |
| `pin 3 --json` | bun-bytecode | 15.279 | 18.226 | 17.697 | 19.713 |
| `unpin 2 --json` | rust | 5.047 | 5.387 | 5.286 | 5.503 |
| `unpin 2 --json` | go | 6.802 | 7.080 | 7.078 | 7.338 |
| `unpin 2 --json` | bun-bytecode | 16.869 | 17.574 | 17.702 | 19.205 |
| `mute 2 --json` | rust | 4.796 | 5.647 | 5.377 | 5.808 |
| `mute 2 --json` | go | 6.180 | 6.541 | 6.808 | 7.992 |
| `mute 2 --json` | bun-bytecode | 15.973 | 17.471 | 17.747 | 20.222 |
| `unmute 2 --json` | rust | 5.187 | 5.499 | 5.586 | 6.158 |
| `unmute 2 --json` | go | 6.415 | 6.870 | 6.915 | 7.489 |
| `unmute 2 --json` | bun-bytecode | 16.109 | 16.599 | 16.883 | 17.949 |
| `move 2 --window 2 --index 0 --json` | rust | 5.101 | 5.258 | 5.449 | 6.374 |
| `move 2 --window 2 --index 0 --json` | go | 5.998 | 6.916 | 6.876 | 7.445 |
| `move 2 --window 2 --index 0 --json` | bun-bytecode | 16.081 | 16.627 | 17.517 | 20.472 |
| `group Bench 2 4 --color cyan --json` | rust | 4.841 | 5.183 | 5.190 | 5.493 |
| `group Bench 2 4 --color cyan --json` | go | 6.468 | 6.582 | 6.648 | 6.912 |
| `group Bench 2 4 --color cyan --json` | bun-bytecode | 15.957 | 16.315 | 16.325 | 16.721 |
| `group --add Work 2 --json` | rust | 4.930 | 5.075 | 5.209 | 5.701 |
| `group --add Work 2 --json` | go | 6.447 | 6.711 | 6.732 | 7.013 |
| `group --add Work 2 --json` | bun-bytecode | 15.701 | 15.784 | 16.624 | 18.380 |
| `update-group Work --title Updated --collapsed --json` | rust | 4.702 | 4.754 | 5.054 | 5.629 |
| `update-group Work --title Updated --collapsed --json` | go | 6.230 | 6.805 | 6.709 | 7.119 |
| `update-group Work --title Updated --collapsed --json` | bun-bytecode | 15.950 | 16.600 | 17.625 | 20.451 |
| `ungroup 4 --json` | rust | 4.637 | 5.364 | 5.197 | 5.485 |
| `ungroup 4 --json` | go | 6.071 | 6.973 | 6.905 | 7.875 |
| `ungroup 4 --json` | bun-bytecode | 15.552 | 16.097 | 16.066 | 16.629 |
| `move-group Work --index 0 --json` | rust | 4.819 | 5.205 | 5.182 | 5.585 |
| `move-group Work --index 0 --json` | go | 5.995 | 6.240 | 6.314 | 6.731 |
| `move-group Work --index 0 --json` | bun-bytecode | 14.803 | 15.554 | 15.427 | 16.134 |

## 2000 tabs (599.7 KiB), reference: rust

5 measured runs, 1 warmup iterations. Times include process startup, socket exchange and output capture.

| Scenario | rust median (ms) | speedup vs rust | go median (ms) | speedup vs rust | bun-bytecode median (ms) | speedup vs rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `--version` | 3.652 | 1.00x | 4.386 | 0.83x | 11.040 | 0.33x |
| `--help` | 3.679 | 1.00x | 4.412 | 0.83x | 10.858 | 0.34x |
| `list` | 7.774 | 1.00x | 11.178 | 0.70x | 24.712 | 0.31x |
| `list --json` | 10.985 | 1.00x | 12.455 | 0.88x | 54.823 | 0.20x |
| `switch 2` | 6.308 | 1.00x | 9.632 | 0.65x | 22.859 | 0.28x |
| `close 2 4 --json` | 10.704 | 1.00x | 16.973 | 0.63x | 32.630 | 0.33x |
| `groups --json` | 6.186 | 1.00x | 10.382 | 0.60x | 24.744 | 0.25x |
| `status` | 4.232 | 1.00x | 5.088 | 0.83x | 13.158 | 0.32x |
| `list --mru` | 7.539 | 1.00x | 10.975 | 0.69x | 24.476 | 0.31x |
| `switch 2 --focus` | 6.461 | 1.00x | 9.731 | 0.66x | 23.309 | 0.28x |
| `switch 2 --mru` | 6.441 | 1.00x | 10.069 | 0.64x | 23.480 | 0.27x |
| `switch 2 --id` | 6.756 | 1.00x | 10.026 | 0.67x | 23.966 | 0.28x |
| `switch accounts.example.com` | 7.069 | 1.00x | 10.392 | 0.68x | 24.068 | 0.29x |
| `status --json` | 5.727 | 1.00x | 4.694 | 1.22x | 11.976 | 0.48x |
| `pin 3 --json` | 9.767 | 1.00x | 16.319 | 0.60x | 30.897 | 0.32x |
| `unpin 2 --json` | 9.748 | 1.00x | 15.867 | 0.61x | 31.457 | 0.31x |
| `mute 2 --json` | 9.646 | 1.00x | 16.079 | 0.60x | 31.284 | 0.31x |
| `unmute 2 --json` | 9.957 | 1.00x | 16.139 | 0.62x | 30.257 | 0.33x |
| `move 2 --window 2 --index 0 --json` | 9.862 | 1.00x | 16.092 | 0.61x | 30.811 | 0.32x |
| `group Bench 2 4 --color cyan --json` | 9.812 | 1.00x | 16.257 | 0.60x | 31.316 | 0.31x |
| `group --add Work 2 --json` | 9.410 | 1.00x | 16.579 | 0.57x | 32.277 | 0.29x |
| `update-group Work --title Updated --collapsed --json` | 9.716 | 1.00x | 15.914 | 0.61x | 30.591 | 0.32x |
| `ungroup 4 --json` | 9.863 | 1.00x | 16.226 | 0.61x | 30.992 | 0.32x |
| `move-group Work --index 0 --json` | 9.895 | 1.00x | 16.098 | 0.61x | 32.405 | 0.31x |

Correctness (exit code, stdout, stderr; includes warmups and every measured run):

| Scenario | rust | go | bun-bytecode |
| --- | --- | --- | --- |
| `--version` | PASS | PASS | PASS |
| `--help` | PASS | PASS | PASS |
| `list` | PASS | PASS | PASS |
| `list --json` | PASS | PASS | PASS |
| `switch 2` | PASS | PASS | PASS |
| `close 2 4 --json` | PASS | PASS | PASS |
| `groups --json` | PASS | PASS | PASS |
| `status` | PASS | PASS | PASS |
| `list --mru` | PASS | PASS | PASS |
| `switch 2 --focus` | PASS | PASS | PASS |
| `switch 2 --mru` | PASS | PASS | PASS |
| `switch 2 --id` | PASS | PASS | PASS |
| `switch accounts.example.com` | PASS | PASS | PASS |
| `status --json` | PASS | PASS | PASS |
| `pin 3 --json` | PASS | PASS | PASS |
| `unpin 2 --json` | PASS | PASS | PASS |
| `mute 2 --json` | PASS | PASS | PASS |
| `unmute 2 --json` | PASS | PASS | PASS |
| `move 2 --window 2 --index 0 --json` | PASS | PASS | PASS |
| `group Bench 2 4 --color cyan --json` | PASS | PASS | PASS |
| `group --add Work 2 --json` | PASS | PASS | PASS |
| `update-group Work --title Updated --collapsed --json` | PASS | PASS | PASS |
| `ungroup 4 --json` | PASS | PASS | PASS |
| `move-group Work --index 0 --json` | PASS | PASS | PASS |

| Binary | File size (bytes) | Peak RSS, list --json (bytes) |
| --- | ---: | ---: |
| rust | 800720 | 10797056 |
| go | 2710546 | 14008320 |
| bun-bytecode | 72942962 | 71139328 |

Timing details (ms):

| Scenario | Binary | min | median | mean | p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| `--version` | rust | 3.335 | 3.652 | 3.633 | 3.809 |
| `--version` | go | 3.710 | 4.386 | 4.238 | 4.556 |
| `--version` | bun-bytecode | 9.883 | 11.040 | 11.119 | 12.357 |
| `--help` | rust | 3.608 | 3.679 | 3.727 | 3.871 |
| `--help` | go | 4.317 | 4.412 | 4.523 | 4.998 |
| `--help` | bun-bytecode | 10.795 | 10.858 | 11.111 | 11.791 |
| `list` | rust | 7.482 | 7.774 | 8.079 | 9.253 |
| `list` | go | 10.889 | 11.178 | 11.174 | 11.510 |
| `list` | bun-bytecode | 24.089 | 24.712 | 24.743 | 25.271 |
| `list --json` | rust | 10.662 | 10.985 | 10.904 | 11.107 |
| `list --json` | go | 11.878 | 12.455 | 12.519 | 13.240 |
| `list --json` | bun-bytecode | 52.747 | 54.823 | 54.774 | 56.593 |
| `switch 2` | rust | 5.856 | 6.308 | 6.339 | 6.986 |
| `switch 2` | go | 9.269 | 9.632 | 9.757 | 10.520 |
| `switch 2` | bun-bytecode | 22.286 | 22.859 | 22.815 | 23.346 |
| `close 2 4 --json` | rust | 10.158 | 10.704 | 11.120 | 12.520 |
| `close 2 4 --json` | go | 16.298 | 16.973 | 17.245 | 18.260 |
| `close 2 4 --json` | bun-bytecode | 31.656 | 32.630 | 32.851 | 34.475 |
| `groups --json` | rust | 6.067 | 6.186 | 6.345 | 6.799 |
| `groups --json` | go | 10.130 | 10.382 | 10.646 | 11.557 |
| `groups --json` | bun-bytecode | 24.061 | 24.744 | 24.806 | 25.302 |
| `status` | rust | 4.168 | 4.232 | 4.292 | 4.549 |
| `status` | go | 4.646 | 5.088 | 5.344 | 6.950 |
| `status` | bun-bytecode | 12.552 | 13.158 | 13.296 | 13.823 |
| `list --mru` | rust | 7.349 | 7.539 | 7.575 | 7.851 |
| `list --mru` | go | 10.443 | 10.975 | 11.153 | 12.066 |
| `list --mru` | bun-bytecode | 23.779 | 24.476 | 24.417 | 25.492 |
| `switch 2 --focus` | rust | 6.084 | 6.461 | 6.586 | 7.509 |
| `switch 2 --focus` | go | 9.575 | 9.731 | 9.880 | 10.450 |
| `switch 2 --focus` | bun-bytecode | 23.017 | 23.309 | 23.482 | 24.258 |
| `switch 2 --mru` | rust | 6.315 | 6.441 | 6.453 | 6.662 |
| `switch 2 --mru` | go | 9.243 | 10.069 | 9.843 | 10.424 |
| `switch 2 --mru` | bun-bytecode | 22.793 | 23.480 | 23.559 | 24.603 |
| `switch 2 --id` | rust | 5.942 | 6.756 | 6.780 | 7.304 |
| `switch 2 --id` | go | 9.930 | 10.026 | 10.016 | 10.114 |
| `switch 2 --id` | bun-bytecode | 23.328 | 23.966 | 23.840 | 24.276 |
| `switch accounts.example.com` | rust | 6.571 | 7.069 | 7.642 | 10.373 |
| `switch accounts.example.com` | go | 9.841 | 10.392 | 10.492 | 11.265 |
| `switch accounts.example.com` | bun-bytecode | 22.871 | 24.068 | 24.057 | 25.334 |
| `status --json` | rust | 3.906 | 5.727 | 5.057 | 5.825 |
| `status --json` | go | 4.330 | 4.694 | 4.843 | 5.505 |
| `status --json` | bun-bytecode | 11.678 | 11.976 | 12.001 | 12.367 |
| `pin 3 --json` | rust | 9.379 | 9.767 | 9.722 | 10.034 |
| `pin 3 --json` | go | 15.720 | 16.319 | 16.174 | 16.532 |
| `pin 3 --json` | bun-bytecode | 29.010 | 30.897 | 30.810 | 32.510 |
| `unpin 2 --json` | rust | 9.381 | 9.748 | 9.696 | 9.970 |
| `unpin 2 --json` | go | 15.369 | 15.867 | 15.975 | 16.895 |
| `unpin 2 --json` | bun-bytecode | 30.707 | 31.457 | 31.791 | 33.199 |
| `mute 2 --json` | rust | 9.490 | 9.646 | 9.722 | 9.973 |
| `mute 2 --json` | go | 15.881 | 16.079 | 16.171 | 16.678 |
| `mute 2 --json` | bun-bytecode | 29.747 | 31.284 | 31.727 | 35.163 |
| `unmute 2 --json` | rust | 9.195 | 9.957 | 9.788 | 10.085 |
| `unmute 2 --json` | go | 15.757 | 16.139 | 16.386 | 17.410 |
| `unmute 2 --json` | bun-bytecode | 29.724 | 30.257 | 30.420 | 31.363 |
| `move 2 --window 2 --index 0 --json` | rust | 9.620 | 9.862 | 9.896 | 10.215 |
| `move 2 --window 2 --index 0 --json` | go | 15.384 | 16.092 | 16.003 | 16.717 |
| `move 2 --window 2 --index 0 --json` | bun-bytecode | 30.093 | 30.811 | 30.856 | 31.729 |
| `group Bench 2 4 --color cyan --json` | rust | 9.548 | 9.812 | 9.910 | 10.722 |
| `group Bench 2 4 --color cyan --json` | go | 15.791 | 16.257 | 16.650 | 17.623 |
| `group Bench 2 4 --color cyan --json` | bun-bytecode | 30.658 | 31.316 | 31.235 | 31.859 |
| `group --add Work 2 --json` | rust | 8.931 | 9.410 | 9.397 | 9.871 |
| `group --add Work 2 --json` | go | 15.931 | 16.579 | 16.714 | 17.901 |
| `group --add Work 2 --json` | bun-bytecode | 30.664 | 32.277 | 32.203 | 33.737 |
| `update-group Work --title Updated --collapsed --json` | rust | 9.354 | 9.716 | 9.683 | 9.971 |
| `update-group Work --title Updated --collapsed --json` | go | 14.824 | 15.914 | 15.699 | 16.837 |
| `update-group Work --title Updated --collapsed --json` | bun-bytecode | 28.834 | 30.591 | 30.165 | 30.992 |
| `ungroup 4 --json` | rust | 9.388 | 9.863 | 10.493 | 13.541 |
| `ungroup 4 --json` | go | 15.662 | 16.226 | 16.349 | 17.437 |
| `ungroup 4 --json` | bun-bytecode | 29.750 | 30.992 | 30.740 | 31.485 |
| `move-group Work --index 0 --json` | rust | 8.756 | 9.895 | 9.651 | 10.156 |
| `move-group Work --index 0 --json` | go | 15.882 | 16.098 | 16.193 | 16.644 |
| `move-group Work --index 0 --json` | bun-bytecode | 31.253 | 32.405 | 32.185 | 33.053 |

## Protocol limits

The fixture covers deterministic successes and newer-revision refreshed snapshots. It does not cover real app-side switch coalescing, Chrome focus/latency, persistence across connections, error/reconnect paths, or full Chrome tab-strip reindexing. See [README.md](README.md) for methodology and coverage limits. Raw samples and additional validation logs are under ignored `bench/bin/`.
