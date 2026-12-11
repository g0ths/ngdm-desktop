# OXFUN super-resolution models

The three GLSL profiles bundle **Anime4K**, copyright (c) 2019–2021 bloc97.
The Clamp Highlights and CNN shaders use the MIT License. The two
AutoDownscalePre helper shaders included only in NVIDIA mode use the Unlicense
(public-domain dedication). Original copyright and license notices are
preserved in every included shader section. The combined distribution license
expression is `MIT AND Unlicense`; Performance and Quality remain MIT only.

Source: https://github.com/bloc97/Anime4K
Pinned revision: `7684e9586f8dcc738af08a1cdceb024cc184f426`.
Exact upstream URLs, byte lengths and SHA-256 digests are in
`model-manifest.json`. `scripts/vendor-super-resolution.cjs` reproducibly
concatenates the original files without changing model weights. The only hook
logic changed is the secondary Restore CNN M guard described below. The
manifest records original source hashes and per-source licenses separately
from each profile's generated transformation hashes.

| OXFUN mode | Pipeline |
| --- | --- |
| Performance | Clamp Highlights → Restore CNN M → Upscale CNN x2 M |
| Quality | Clamp Highlights → Restore CNN L → Upscale CNN x2 L |
| NVIDIA | Clamp Highlights → Restore CNN VL → Upscale CNN x2 VL → conditional Restore CNN M → AutoDownscalePre x2 → AutoDownscalePre x4 → Upscale CNN x2 M |

NVIDIA mode is an OXFUN high-load profile tuned on an NVIDIA GPU. It uses the
same portable GLSL technology, **not NVIDIA RTX Video Super Resolution**, CUDA,
TensorRT or a proprietary NVIDIA neural model. GPU vendor gating is a product
performance precaution, not a claim that these shaders cannot run on AMD/Intel.
No NVIDIA SDK or runtime is redistributed by these shader files.

The first Restore runs at the source resolution. Original conditional CNN
upscale passes run only when both output dimensions exceed their current MAIN
input by a factor of 1.2. Performance and Quality files are byte-for-byte
unchanged by this NVIDIA profile upgrade.

The NVIDIA chain follows the pinned official A+A HQ order, with one deliberate
hook change: all eight secondary Restore CNN M passes additionally bind NATIVE
and use `OUTPUT.w NATIVE.w 2 * < ! OUTPUT.h NATIVE.h 2 * < ! *`. This includes
exactly 2x and requires BOTH output dimensions to be at least twice the original
pre-MAIN NATIVE dimensions. No shader in this chain hooks or saves NATIVE.
Removing these added guard lines restores the original Restore CNN M bytes,
including every neural weight and SAVE name. Every other section is unmodified.

At smaller output sizes, secondary restoration is skipped. AutoDownscalePre
retains its upstream conditional sizing logic, so 1.2x–2x outputs need not be
pixel-identical to the earlier three-file VL profile. At exactly 2x, the final
Upscale CNN M normally skips because the first upscale already reached the
output size. The app's existing scalers fit the result to the video rectangle.
The secondary restoration can increase ringing, aliasing or banding on some
content; the profile is not a guarantee of superior quality for every video.

MIT License

Copyright (c) 2019-2021 bloc97
All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## AutoDownscalePre x2 / x4 — Unlicense

This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <https://unlicense.org>
