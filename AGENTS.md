# Working on pstack-t3

Read `AGENTS.local.md` if present. It is ignored by Git; keep machine-specific instructions there.

Run `node --test test/` with `PSTACK_UPSTREAM` set to the absolute path of a `cursor/plugins` checkout at the revision in `evidence/pstack-commit.txt`. Use a temporary `PSTACK_T3_HOME` and `PSTACK_T3_BUILD` when exercising the installer. Do not edit the upstream checkout or test against a user's installed skills.
