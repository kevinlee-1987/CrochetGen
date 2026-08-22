# CrochetGen Pattern JSON v1

`crochetgen-pattern.json` is the public, deterministic hand-crochet artifact. It is separate from upstream `pattern.json`, which remains an algorithm/debug representation.

## Status boundary

- `ready-for-physical-trial`: all syntax, vocabulary, sequence, and stitch arithmetic checks pass.
- This status does not mean the physical size or shape has been verified.
- A failed normalization or validation publishes no candidate directory.

## Supported vocabulary

| Token | Consumption | Production | Meaning |
|---|---:|---:|---|
| `mr` | 0 | declared first-round count | Magic-ring foundation using sc |
| `sc` | 1 per repeat | 1 per repeat | US single crochet |
| `inc` | 1 per repeat | 2 per repeat | Two sc in one stitch |
| `dec` | 2 per repeat | 1 per repeat | Invisible decrease |
| finish method | remaining open stitches | 0 | FO, sew through front loops, close |

Slip stitches, skips, half-double crochet, multi-increases, and three-or-more-stitch decreases are not part of the v1 executable vocabulary.

## Required invariants

Every exported artifact must pass all fields in `pattern-validation.json`:

- starts with a magic ring;
- ends with fasten-off and sewn closure;
- uses consecutive round numbers and positive integer counts;
- uses only the supported vocabulary;
- consumes exactly the previous round count;
- produces exactly the declared current round count.

## Normalization policy

The v1 exporter keeps the validated CrochetPARADE round-count silhouette but evenly redistributes standard increases and decreases. It records source and normalized profiles plus warnings in the JSON artifact.

Allowed automatic transformations are deliberately bounded:

1. Remove a one-chain foundation and express the first crochet round as `MR`.
2. Raise the first-round count only enough to make the next round possible without a multi-increase.
3. Evenly redistribute `inc` or `dec` operations while conserving counts.
4. Omit an impossible final decrease and sew closed only when eight or fewer stitches remain.

Any impossible transition before the final closure fails closed. The exporter does not silently clamp arbitrary middle rounds or claim that a structurally valid result is physically verified.

## Determinism

The file contains no timestamps or random identifiers. The same upstream pattern, validated count profile, dimensions, and generator code produce byte-identical JSON and Chinese Markdown outputs.
