# p0.3.7 reference build (fixture)

These three files are the exact p0.3.7 wire protocol shipped in commit `17a749a`
(release `v0.1.0-rc.2`). They exist so the mixed-version gate can run a REAL older build
instead of skipping: a compatibility test that silently skips is not a test.

Source: `git archive 17a749a src/{bridge-v030,protocol,roles}.ts`.
Do not edit. To refresh, re-run that command.
