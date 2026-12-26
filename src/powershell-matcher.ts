import { execFile } from "node:child_process";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

const parameterSchema = z.object({
  name: z.string().min(1),
  aliases: z.array(z.string()),
});
type Parameter = z.infer<typeof parameterSchema>;

const metadataScript = `
$ErrorActionPreference = 'Stop'
$name = [Console]::In.ReadToEnd()
Import-Module SolidFire.Core -ErrorAction Stop | Out-Null
$command = Get-Command -Name ("SolidFire.Core\\" + $name) -ErrorAction Stop
if (@($command).Count -ne 1 -or $command.ModuleName -ne 'SolidFire.Core') { throw 'Command not found' }
$parameters = @($command.Parameters.Values | ForEach-Object {
    @{ name = $_.Name; aliases = @($_.Aliases) }
})
ConvertTo-Json -InputObject $parameters -Compress -Depth 4
`;
const encodedScript = Buffer.from(metadataScript, "utf16le").toString("base64");

async function loadParameters(command: string): Promise<Parameter[]> {
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      "pwsh",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(new Error("Unable to load installed SolidFire.Core cmdlet metadata."));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => {
      reject(new Error("Unable to load installed SolidFire.Core cmdlet metadata."));
    });
    child.stdin?.end(command);
  });
  try {
    return z.array(parameterSchema).min(1).parse(JSON.parse(output));
  } catch {
    throw new Error("Installed SolidFire.Core returned invalid cmdlet metadata.");
  }
}

function distance(left: string, right: string): number {
  const rows = Array.from({ length: left.length + 1 }, () =>
    Array<number>(right.length + 1).fill(0),
  );
  for (let i = 0; i <= left.length; i++) rows[i]![0] = i;
  for (let j = 0; j <= right.length; j++) rows[0]![j] = j;
  for (let i = 1; i <= left.length; i++) {
    for (let j = 1; j <= right.length; j++) {
      rows[i]![j] = Math.min(
        rows[i - 1]![j]! + 1,
        rows[i]![j - 1]! + 1,
        rows[i - 1]![j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        rows[i]![j] = Math.min(rows[i]![j]!, rows[i - 2]![j - 2]! + 1);
      }
    }
  }
  return rows[left.length]![right.length]!;
}

export function suggestParameter(parameters: Parameter[], typo: string): string | null {
  const input = typo.toLowerCase();
  if (parameters.some((parameter) =>
    [parameter.name, ...parameter.aliases].some((name) =>
      name.toLowerCase().startsWith(input),
    ),
  )) return null;

  const maxDistance = Math.min(2, Math.floor(input.length / 3));
  let best = maxDistance + 1;
  let suggestion: string | null = null;
  let tied = false;
  for (const parameter of parameters) {
    const score = distance(input, parameter.name.toLowerCase());
    if (score < best) {
      best = score;
      suggestion = parameter.name;
      tied = false;
    } else if (score === best) {
      tied = true;
    }
  }
  return best <= maxDistance && !tied ? suggestion : null;
}

export function registerPowerShellMatcher(
  server: McpServer,
  getParameters: (command: string) => Promise<Parameter[]> = loadParameters,
): void {
  server.registerTool(
    "suggest_powershell_parameter",
    {
      title: "Suggest a SolidFire PowerShell parameter",
      description: "Match a mistyped parameter against locally installed SolidFire.Core cmdlet metadata. Do not send values or command lines.",
      inputSchema: z.strictObject({
        command: z.string().max(128).regex(/^[A-Za-z]+-SF[A-Za-z0-9]+$/i),
        parameter: z.string().max(128).regex(/^[A-Za-z][A-Za-z0-9]*$/),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ command, parameter }) => ({
      content: [{
        type: "text" as const,
        text: JSON.stringify({ suggestion: suggestParameter(await getParameters(command), parameter) }),
      }],
    }),
  );
}
