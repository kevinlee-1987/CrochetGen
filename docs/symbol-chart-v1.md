# Two-dimensional symbol chart v1

The local Web MVP renders every validated pattern round as a compact two-dimensional symbol sequence derived directly from `crochetgen-pattern.json`.

## Symbol vocabulary

The page uses US terminology and displays a persistent legend:

| Symbol | Pattern token | Meaning |
|---|---|---|
| `○` | `mr` | magic ring |
| `×` | `sc` | single crochet |
| `∨` | `inc` | two single crochet stitches in one stitch |
| `∧` | `dec` | invisible decrease over two stitches |

`×N` after a symbol means that the same Pattern JSON token is repeated `N` times. `FO` is a finishing instruction rather than a numbered round token, so its full instruction remains at the end of the text pattern.

This is a compact MVP screen notation. The visible legend is authoritative; the application does not claim that the glyph styling is a publication-standard commercial chart system.

## Data consistency

Each symbol row is produced from the same round object used by the text table:

- token order comes from `round.tokens`;
- the left and right counts come from `startCount` and `endCount`;
- the accessible label uses `instructionZh` and `endCount`;
- no symbol sequence is independently reconstructed from the display text.

The generation pipeline validates token legality and round arithmetic before publishing the Pattern JSON. The page does not invent or repair tokens during rendering.

## Synchronized round selection

Exactly one round is selected at a time. Selecting a symbol row or text-table row synchronizes:

1. the selected symbol row;
2. the selected text instruction row;
3. the small increase/decrease position track;
4. the highlighted approximate round guide in the WebGL preview.

The selected-round summary repeats the round number, text instruction, and end count. In the symbol list, the arrow keys move one round, while `Home` and `End` select the first and last round. The full-size symbol rows are the primary touch targets; the compact three-dimensional position track is a visual state indicator.
