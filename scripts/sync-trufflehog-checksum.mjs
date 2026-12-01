#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const workflowPath = path.resolve(__dirname, "../.github/workflows/pr-test.yaml");

const VERSION_RE = /^\s*TRUFFLEHOG_VERSION:\s*([0-9]+\.[0-9]+\.[0-9]+)\s*$/m;
const SHA_RE = /^(\s*TRUFFLEHOG_LINUX_AMD64_SHA256:\s*)([a-f0-9]{64})(\s*)$/m;

async function getReleaseChecksums(version) {
  const checksumsUrl = `https://github.com/trufflesecurity/trufflehog/releases/download/v${version}/trufflehog_${version}_checksums.txt`;
  const response = await fetch(checksumsUrl);

  if (!response.ok) {
    throw new Error(
      `Failed to download checksums (${response.status} ${response.statusText}) from ${checksumsUrl}`,
    );
  }

  return response.text();
}

function findLinuxAmd64Sha(checksumsText, version) {
  const archiveName = `trufflehog_${version}_linux_amd64.tar.gz`;
  const line = checksumsText
    .split("\n")
    .find((entry) => entry.trim().endsWith(` ${archiveName}`));

  if (!line) {
    throw new Error(`Could not find checksum line for ${archiveName}`);
  }

  const sha = line.trim().split(/\s+/)[0];

  if (!/^[a-f0-9]{64}$/.test(sha)) {
    throw new Error(`Invalid SHA256 value found for ${archiveName}: ${sha}`);
  }

  return sha;
}

async function main() {
  const workflow = await readFile(workflowPath, "utf8");

  const versionMatch = workflow.match(VERSION_RE);
  if (!versionMatch) {
    throw new Error("Could not find TRUFFLEHOG_VERSION in workflow file");
  }

  const version = versionMatch[1];
  const checksumsText = await getReleaseChecksums(version);
  const sha = findLinuxAmd64Sha(checksumsText, version);

  const shaMatch = workflow.match(SHA_RE);
  if (!shaMatch) {
    throw new Error("Could not find TRUFFLEHOG_LINUX_AMD64_SHA256 in workflow file");
  }

  if (shaMatch[2] === sha) {
    console.log(`Checksum already up to date for TruffleHog v${version}`);
    return;
  }

  const updatedWorkflow = workflow.replace(SHA_RE, `$1${sha}$3`);
  await writeFile(workflowPath, updatedWorkflow, "utf8");

  console.log(`Updated TruffleHog checksum for v${version}: ${sha}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
