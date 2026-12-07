import { claude } from "@machines/module-claude";
import { cliGuidance } from "@machines/module-cli-guidance";
import { cliproxyapiDiscovery } from "@machines/module-cliproxyapi-discovery";
import { codex } from "@machines/module-codex";
import { cpa } from "@machines/module-cpa";
import { executor } from "@machines/module-executor";
import { hex } from "@machines/module-hex";
import { opencodeService } from "@machines/module-opencode-service";
import { skillHome } from "@machines/module-skill-home";
import { t3 } from "@machines/module-t3";

/** First-party modules built into the binary; a config enables them by name. */
export const modules = [
  t3,
  skillHome,
  cpa,
  codex,
  claude,
  executor,
  cliGuidance,
  cliproxyapiDiscovery,
  opencodeService,
  hex,
] as const;
