# Third-party notices

Machines' standalone executables embed the Bun runtime and bundle JavaScript
from Effect. The applicable notices are in [LICENSES](LICENSES/).

| Component                                  | Version                                                                                                         | Notice                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Bun                                        | 1.4.4                                                                                                           | [Bun license and linked-library notices](LICENSES/Bun.md)       |
| JavaScriptCore                             | Bun's [pinned WebKit revision](https://github.com/oven-sh/WebKit/tree/d6375c72affe0f70222cdcb45012b10f0bf3a9d5) | [LGPL 2 and JavaScriptCore notice](LICENSES/JavaScriptCore.txt) |
| Effect, Platform Bun, Platform Node Shared | 4.1.4                                                                                                           | [MIT](LICENSES/Effect.txt)                                      |
| ws                                         | 8.23.0                                                                                                          | [MIT](LICENSES/ws.txt)                                          |

The release includes `machines-relink.mjs`, the application bundle without
Bun. To relink it against a modified JavaScriptCore, build Bun with the
modified library using [Bun's instructions](LICENSES/Bun.md#javascriptcore).
Then use a Bun compiler on the same platform to combine the application
bundle with that runtime:

```sh
bun build --compile \
  --compile-executable-path=/absolute/path/to/modified/bun \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --outfile=./machines machines-relink.mjs
./machines --version
```
