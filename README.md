# pstack-t3

Use [Lauren Tan's pstack skills](https://github.com/cursor/plugins/tree/main/pstack) in T3 Code. This unofficial port provides a [T3 adapter](t3.md) and a generator that builds from a separate upstream checkout. It does not vendor the skill tree, your models or T3's tool schemas.

## Install from source

Use a Unix-like environment with Node.js 22 or newer, Git 2.31 or newer, and a running T3 Code session with its local MCP endpoint available. No npm dependencies or API keys are needed for installation. Skills that delegate work can use paid models; check the role choices before invoking them.

1. Copy this repository's clone URL. In a terminal with space for two sibling checkouts:

   ```sh
   printf 'Paste the pstack-t3 clone URL: '
   read -r port_url
   git clone "$port_url" pstack-t3
   git clone https://github.com/cursor/plugins.git cursor-plugins
   cd pstack-t3
   export PSTACK_UPSTREAM="$(cd ../cursor-plugins && pwd -P)"
   git -C "$PSTACK_UPSTREAM" switch --detach "$(cat evidence/pstack-commit.txt)"
   ```

2. From this checkout **inside a T3 Code session**, capture its tool interface locally. This lists tools; it does not start a reviewer or a model. The resulting schema is ignored by Git. If this is a new shell, set `PSTACK_UPSTREAM` again.

   ```sh
   export PSTACK_UPSTREAM="$(cd ../cursor-plugins && pwd -P)"
   node t3call.mjs --refresh-schemas
   node generate-pstack-t3-tree.mjs --install
   node generate-pstack-t3-tree.mjs --doctor
   ```

3. Start a new T3 thread and invoke `setup-pstack` to choose role models. It picks from the models your own T3 session lists, since organizations enable different ones, and asks you to confirm. Rerun it when your access changes. The port links skills under `~/.agents/skills` and `~/.claude/skills`. The wrapper is `~/.local/bin/t3call`; add that directory to `PATH` if needed. The upstream checkout is never edited by the generator. Keep both checkouts available for diagnosis, updates and removal.

To try the install without touching your existing skills, set `PSTACK_T3_HOME` to an empty temporary directory and `PSTACK_T3_BUILD` to a separate directory **before** step 2. Use the same values for removal. `--doctor` is offline and read-only; the installer stops if an existing file or link isn't its own.

```sh
node generate-pstack-t3-tree.mjs --uninstall
```

## Reviews and development

- [Verify the checkout](docs/checkout-verification.md): freeze the parent, measure the paused reviewer, compare again after completion. This proves snapshot agreement at those times only.
- [Verify model and effort](docs/review-verification.md): check what answered. The optional Claude transcript can establish configured effort, not reasoning consumed.
- [Recover a review](docs/review-recovery.md) without duplicating paid work.

Run `node --test test/` from this checkout with `PSTACK_UPSTREAM` set as above. The ordinary review protocol was exercised on one host with native Claude; that is not a certification of every provider. OpenCode was not tested.

## Attribution

pstack is by Lauren Tan. The generator is adapted from [the upstream harness generator](https://github.com/cursor/plugins/blob/3dbd22ff12742fb28c9700b9760baa29ed41dc13/scripts/generate-pstack-harness-trees.mjs); upstream identifies the [repository license](https://github.com/cursor/plugins/blob/3dbd22ff12742fb28c9700b9760baa29ed41dc13/README.md#license) as MIT. See [LICENSE](LICENSE). The generated tree also retains pstack's original license. This release does not distribute T3 Code, provider logs or captured tool definitions.
