# Third-party programs in this folder

Lightkeeper's own code is under the MIT licence in `LICENSE` at the top of the repository. The two
programs in this folder belong to others and are **not** covered by it. They are the files Hearth
carries in `public/homehook/` (https://github.com/rudra-avatar/Hearth), taken from the Input Hook app
(`org.webosbrew.inputhook`, its `main` branch of October 2026) and carried here unchanged. The server
starts them only on webOS 2 and 3, and only with *Home opens only Lightkeeper* turned on in the
settings. They run as separate programs; Lightkeeper's code does not link to them.

| File | Project | Licence | SHA-256 |
|---|---|---|---|
| `libinputhookpp.so` | [inputhookpp](https://github.com/sundermann/inputhookpp) by Sundermann, as built in [Input Hook](https://github.com/Simon34545/lginputhook) by Simon34545 | GPL-3.0 (`inputhookpp-GPL-3.0.txt`); Input Hook's own code BSD-3-Clause, © 2023 simon_34545 (`lginputhook-BSD-3-Clause.txt`) | `de2c155a598827e7b31b2fa2cfe80e1cc7ad9347ccdd16f1c2aeb9bc0db1b49d` |
| `ezinject` | [ezinject](https://github.com/smx-smx/ezinject) by Stefano Moioli (smx-smx) | zlib, © 2021 Stefano Moioli (`ezinject-COPYING.txt`) | `d2def5b3f68a415cf5a4a747ab70115e70a82f721bafbcc0d9c5a7bd5c161160` |

The source code of the GPL-3.0 library is at https://github.com/sundermann/inputhookpp and, with
the changes made for Input Hook, at https://github.com/Simon34545/lginputhook. Anyone may also ask
the Lightkeeper maintainer for a copy, by opening an issue at https://github.com/chiotas/lightkeeper.

The way they are used (the processes, the logs and marker in `/tmp`, the entries in Input Hook's
`/home/root/.config/lginputhook/keybinds.json`, a Home press written to the remote's device to show
LG's Home) is adapted from Hearth's *Map home button* (`src/homehook/homehook.sh`,
`src/lib/homekeycore.ts`, `src/lib/lghomecmd.ts`) into `app/service/server.js`. Hearth's licence:

> MIT License. Copyright (c) 2026 webos-launcher contributors. Copyright (c) 2026 rudra-avatar
> (changes in this fork). Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

The original idea of the hook is by Informatic (the `inputhook` script).
