# Upstream dependencies

## CrochetPARADE Remesher

- Repository: <https://github.com/stassev/CrochetPARADE_Remesher>
- Pinned commit: `81f921d1ad2a5c2c975589361bd4e971f4c1c2c2`
- Upstream version: `0.1.0`
- License: `GPL-3.0-or-later`
- Local path: `vendor/crochetparade-remesher`

The upstream repository is kept as a Git submodule. CrochetGen's adapter treats the upstream CLI and its `pattern.json` as untrusted candidate output: an upstream exit code of zero is not sufficient to publish a result.

Do not update the pinned commit without rerunning:

1. Upstream Rust tests.
2. CrochetGen CLI behavior tests.
3. The fixed STL benchmark suite.
4. CrochetPARADE validation.
5. At least the current physical crochet regression samples.

