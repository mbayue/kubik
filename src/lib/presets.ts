export type PresetRuntime = "bash" | "python" | "node";

export interface CommandPreset {
  id: string;
  label: string;
  command: string;
  runtime: PresetRuntime;
}

export const COMMAND_PRESETS: CommandPreset[] = [
  {
    id: "runtime-probe",
    label: "Runtime probe",
    command: "uname -a && python3 --version && node -v",
    runtime: "bash",
  },
  {
    id: "prime-bench",
    label: "Python prime workload",
    command:
      "python3 -c 'import time; t=time.time(); n=sum(all(x%d for d in range(2,int(x**0.5)+1)) for x in range(2,18000)); print(f\"primes={n}\")'",
    runtime: "python",
  },
  {
    id: "json-pipeline",
    label: "JSON pipeline",
    command:
      "node -e 'const d=[12,48,7,91]; console.log(JSON.stringify({count:d.length,sum:d.reduce((a,b)=>a+b,0)}))'",
    runtime: "node",
  },
  {
    id: "exit-check",
    label: "Non-zero exit check",
    command: "echo checking script exit && exit 1",
    runtime: "bash",
  },
];

export interface RacePreset extends CommandPreset {
  description: string;
}

export const RACE_PRESETS: RacePreset[] = [
  {
    id: "runtime-probe",
    label: "Runtime probe",
    description: "Inspect kernel, Python, and Node versions across providers.",
    command: "uname -a && python3 --version && node -v",
    runtime: "bash",
  },
  {
    id: "prime-bench",
    label: "Python prime workload",
    description: "CPU loop contrasting VM compute speed against hourly price.",
    command:
      "python3 -c 'import time; t=time.time(); n=sum(all(x%d for d in range(2,int(x**0.5)+1)) for x in range(2,18000)); print(f\"primes={n} in {time.time()-t:.3f}s\")'",
    runtime: "python",
  },
  {
    id: "json-pipeline",
    label: "JSON pipeline",
    description:
      "Short Node.js transform highlighting pure cold-boot overhead.",
    command:
      "node -e 'const d=[12,48,7,91]; console.log(JSON.stringify({count:d.length,sum:d.reduce((a,b)=>a+b,0)}))'",
    runtime: "node",
  },
  {
    id: "failover-stress",
    label: "Stream and exit check",
    description:
      "Verifies stdout/stderr stream separation and clean exit codes.",
    command:
      "echo 'running stress check' && echo 'checking exit handling' >&2 && exit 1",
    runtime: "bash",
  },
];
