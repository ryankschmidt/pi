import { CodingTools } from "@earendil-works/pi-durable";
import type { ToolRegistry } from "@earendil-works/pi-durable";

/** Give a Durable agent its coding tools (read, write, edit, bash) from Durable itself. */
export function installCodingTools(registry: ToolRegistry): void {
  registry.install(CodingTools);
}
