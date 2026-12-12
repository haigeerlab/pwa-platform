const core = process.env.SHARD_CORE ?? "";
const frameworks = process.env.SHARD_FRAMEWORKS ?? "";

process.stdout.write(`browser-core=${core}, browser-frameworks=${frameworks}\n`);

if (core !== "success" || frameworks !== "success") {
  process.stderr.write("One or more Chrome browser shards failed or were skipped.\n");
  process.exitCode = 1;
}
