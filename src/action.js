"use strict";

const fs = require("fs");
const path = require("path");
const core = require("@actions/core");
const github = require("@actions/github");
const { execCommand } = require("./command.js");
const { addComment, deleteComment } = require("./github.js");
const { getPlanChanges } = require("./opa.js");
const { buildDriftData } = require("./drift.js");
const { getAlarmCoverage } = require("./alarms.js");
const { summarizePlan } = require("./ai.js");
const {
  getTerragruntVersion,
  useNewTerragruntCli,
} = require("./terragrunt.js");

// Sanitize input to prevent command injection
function sanitizeInput(input, options = {}) {
  const { allowEmpty = true, allowedChars = /[^a-zA-Z0-9\-_/.+=:'"@]/g } =
    options;

  // Check if the input is empty
  if (!input) {
    return allowEmpty ? "" : null;
  }

  return input.replace(allowedChars, "");
}

function parseInputInt(str, def) {
  const parsed = parseInt(str, 10);
  if (isNaN(parsed)) {
    return def;
  }
  return parsed;
}

/**
 * Scans a Terraform plan with trufflehog for secrets
 * @param {string} planOutput The Terraform plan output to scan
 * @param {string} configPath Path to the TruffleHog config file (relative to workspace root)
 * @returns {{isSuccess: boolean, secrets: string[]}} Scan status and detected secrets
 */
function scanPlanForSecrets(planOutput, configPath) {
  try {
    // Resolve config path: default to dist/secrets.yml if not provided,
    // otherwise resolve relative to GitHub workspace root
    const resolvedConfigPath = configPath
      ? path.join(process.env.GITHUB_WORKSPACE, configPath)
      : path.join(__dirname, "secrets.yml");
    const tempPlanFile = path.join(__dirname, "plan.tf");
    fs.writeFileSync(tempPlanFile, planOutput);
    const scanCommand = {
      key: "secret-scan",
      exec: `trufflehog filesystem plan.tf --no-verification --config=${resolvedConfigPath} --json --no-update`,
      output: false,
    };
    let result;
    try {
      result = execCommand(scanCommand, __dirname);
    } finally {
      fs.unlinkSync(tempPlanFile);
    }

    if (!result.isSuccess) {
      core.warning(
        "Trufflehog scan failed, continuing without secret redaction",
      );
      return { isSuccess: false, secrets: [] };
    }

    // Parse JSON output - each line is a separate JSON object
    const secrets = [];
    let isSuccess = true;
    const lines = result.output
      .trim()
      .split("\n")
      .filter((line) => line.trim());

    for (const line of lines) {
      try {
        const secretData = JSON.parse(line);
        if (typeof secretData.Raw === "string" && secretData.Raw) {
          secrets.push(secretData.Raw);
        } else {
          isSuccess = false;
          core.warning("Trufflehog output is missing a non-empty Raw string");
        }
      } catch {
        isSuccess = false;
        core.warning("Failed to parse trufflehog output");
      }
    }

    return { isSuccess, secrets };
  } catch (error) {
    core.warning(`Error during trufflehog scan: ${error.message}`);
    return { isSuccess: false, secrets: [] };
  }
}

/**
 * Redacts detected secrets from plan output by replacing them with ***
 * @param {string} planOutput The original plan output
 * @param {Array} secrets Array of secret values to redact
 * @returns {string} Plan output with secrets redacted
 */
function redactSecretsFromPlan(planOutput, secrets) {
  if (!secrets || secrets.length === 0) {
    return planOutput;
  }

  let redactedPlan = planOutput;
  for (const secret of secrets) {
    redactedPlan = redactedPlan.split(secret).join("***");
  }
  return redactedPlan;
}

/**
 * Runs the action
 */
const action = async () => {
  const isAllowFailure = core.getBooleanInput("allow-failure");
  const isComment = core.getBooleanInput("comment");
  const isCommentDelete = core.getBooleanInput("comment-delete");
  const isTerragrunt = core.getBooleanInput("terragrunt");
  const isOpenTofu = core.getBooleanInput("open-tofu");
  const skipFormat = core.getBooleanInput("skip-fmt");
  const skipPlan = core.getBooleanInput("skip-plan");
  const skipConftest = core.getBooleanInput("skip-conftest");
  const initRunAll = core.getBooleanInput("init-run-all");
  const isAlarms = core.getBooleanInput("alarms");
  const alarmsIgnore = core.getMultilineInput("alarms-ignore");
  const isSecretScan = core.getBooleanInput("secret-scan");
  const secretConfig = core.getInput("secret-config");
  const enableDriftOutput = core.getBooleanInput("enable-drift-output");
  const isSummarizeWithAi = core.getBooleanInput("summarize-with-ai");
  const aiBaseUrl = core.getInput("ai-base-url");
  const aiModel = core.getInput("ai-model");
  const aiApiKey = core.getInput("ai-api-key");
  if (aiApiKey) {
    core.setSecret(aiApiKey);
  }

  const commentTitle = core.getInput("comment-title");
  const directory = core.getInput("directory");
  const terraformInit = core.getMultilineInput("terraform-init");
  const terraformPlan = core.getMultilineInput("terraform-plan");
  const terragruntPlan = core.getMultilineInput("terragrunt-plan");
  const conftestChecks = sanitizeInput(core.getInput("conftest-checks"), {
    allowedChars: /[^a-zA-Z0-9\-_/.+=:'"@?&]/g,
  });
  const token = core.getInput("github-token");
  const octokit = token !== "false" ? github.getOctokit(token) : undefined;

  const planCharLimit = core.getInput("plan-character-limit");
  const conftestCharLimit = core.getInput("conftest-character-limit");

  // Determine binary: support all combinations
  let binary = "terraform";
  if (isTerragrunt) {
    binary = "terragrunt"; // terragrunt will call tofu if configured
  } else if (isOpenTofu) {
    binary = "tofu";
  }
  const summarizeBinary = "tf-summarize";

  // Terragrunt: determine CLI syntax based on installed version.
  // New (>= 0.98.0): terragrunt run [--all] [options] -- <tf-command> [tf-options]
  // Legacy (< 0.98.0): terragrunt [options] <tf-command> [tf-options]
  //                    terragrunt run-all <tf-command>  (for init-run-all)
  let terragruntRun = "";
  let terragruntSep = "";
  let terragruntInitOption = "";
  if (isTerragrunt) {
    const tgVersion = getTerragruntVersion();
    const isNewCli = useNewTerragruntCli(tgVersion);
    const versionStr = tgVersion
      ? `v${tgVersion.major}.${tgVersion.minor}.${tgVersion.patch}`
      : "unknown";
    core.info(
      `Detected Terragrunt version: ${versionStr}. Using ${
        isNewCli ? "new (>= 0.98.0)" : "legacy (< 0.98.0)"
      } CLI syntax.`,
    );
    if (isNewCli) {
      terragruntRun = " run";
      terragruntSep = " --";
      terragruntInitOption = initRunAll ? " --all" : "";
    } else {
      terragruntInitOption = initRunAll ? " run-all" : "";
    }
  }
  const terraformInitOption = terraformInit
    ? terraformInit.map((item) => sanitizeInput(item)).join(" ")
    : "";
  const terraformPlanOption = terraformPlan
    ? terraformPlan.map((item) => sanitizeInput(item)).join(" ")
    : "";
  const terragruntPlanOption = terragruntPlan
    ? " " + terragruntPlan.map((item) => sanitizeInput(item)).join(" ")
    : "";

  const commands = [
    {
      key: "init",
      exec: `${binary}${terragruntRun}${terragruntInitOption}${terragruntSep} init -no-color ${terraformInitOption}`.trim(),
    },
    {
      key: "validate",
      exec: `${binary}${terragruntRun}${terragruntSep} validate -no-color`,
    },
    {
      key: "fmt",
      exec: `${binary}${terragruntRun}${terragruntSep} fmt -check`,
    },
    {
      key: "plan",
      exec: `${binary}${terragruntRun}${terragruntPlanOption}${terragruntSep} plan -no-color -input=false -out=plan.tfplan ${terraformPlanOption}`.trim(),
    },
    {
      key: "show",
      exec: `${binary}${terragruntRun}${terragruntSep} show -no-color -json plan.tfplan | tee plan.json`,
      depends: "plan",
      output: false,
    },
    {
      key: "summary",
      exec: `cat plan.json | ${summarizeBinary} -md`,
      depends: "show",
    },
    {
      key: "conftest",
      depends: "show",
      exec: `conftest test plan.json --no-color --update ${conftestChecks}`,
      output: true,
    },
  ];
  let results = {};
  let isError = false;

  // if not terragrunt and init-run-all is true, then notify the user that this command is only valid for terragrunt
  if (!isTerragrunt && initRunAll) {
    core.error(
      "init-run-all is only valid when using terragrunt, skipping this option",
    );
  }

  // Validate that directory exists
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(directory)) {
    core.setFailed(`Directory ${directory} does not exist`);
    return;
  }

  // Validate input
  if (octokit === undefined && (isComment || isCommentDelete)) {
    core.setFailed("You must pass a GitHub token to comment on PRs");
    return;
  }

  // Exec commands
  for (let command of commands) {
    if (skipPlan) {
      switch (command.key) {
        case "plan":
        case "summary":
        case "show":
        case "conftest":
          results[command.key] = { isSuccess: true, output: "" };
          continue;
      }
    }

    if (skipFormat && command.key === "fmt") {
      results[command.key] = { isSuccess: true, output: "" };
      continue;
    }

    if (skipConftest && command.key === "conftest") {
      results[command.key] = { isSuccess: true, output: "" };
      continue;
    }

    if (!command.depends || results[command.depends].isSuccess) {
      results[command.key] = execCommand(command, directory);
    } else {
      results[command.key] = { isSuccess: false, output: "" };
    }
    isError = isError || !results[command.key].isSuccess;

    // Check for hashicorp/setup-terraform action's terraform_wrapper output
    if (results[command.key].output.indexOf("::debug::exitcode:") > -1) {
      core.setFailed(
        "Error: `hashicorp/setup-terraform` must have `terraform_wrapper: false`",
      );
      return;
    }
  }

  // Delete previous PR comments
  if (isCommentDelete) {
    await deleteComment(octokit, github.context, commentTitle, directory);
  }

  // Check for changes
  let changes = {};
  let alarmCoverage = {};
  if (results.show.isSuccess && !skipPlan) {
    const planJson = JSON.parse(results.show.output);
    changes = await getPlanChanges(planJson);

    // Check that newly created resources have CloudWatch alarms
    if (isAlarms) {
      try {
        alarmCoverage = getAlarmCoverage(planJson, { ignore: alarmsIgnore });
        for (const resource of alarmCoverage.uncovered) {
          core.warning(
            `No CloudWatch alarm coverage for ${resource.address} (${resource.service})`,
          );
        }
      } catch (e) {
        core.warning(`Failed to check alarm coverage: ${e}`);
      }
    }
  }

  // Comment on PR if changes or errors
  if (isComment && (changes.isChanges || isError || skipPlan)) {
    const planLimit = parseInputInt(planCharLimit, 30000);
    const conftestLimit = parseInputInt(conftestCharLimit, 2000);

    // Scan for secrets and redact if secret scanning is enabled
    let secretScanSuccess = !isSecretScan;
    if (isSecretScan && !skipPlan) {
      const scan = scanPlanForSecrets(
        `${results.plan.output}\n${results.summary.output}`,
        secretConfig,
      );
      secretScanSuccess = scan.isSuccess;
      if (scan.secrets.length > 0) {
        results.plan.output = redactSecretsFromPlan(
          results.plan.output,
          scan.secrets,
        );
        results.summary.output = redactSecretsFromPlan(
          results.summary.output,
          scan.secrets,
        );
      }
    }

    // Summarize the (redacted) plan with AI if enabled and configured
    let aiSummary;
    if (isSummarizeWithAi && changes.isChanges && results.plan.isSuccess) {
      if (!aiBaseUrl || !aiModel || !aiApiKey) {
        core.warning(
          "summarize-with-ai requires ai-base-url, ai-model and ai-api-key, skipping AI summary",
        );
      } else if (!secretScanSuccess) {
        core.warning("Secret scan failed, skipping AI summary");
      } else {
        try {
          aiSummary = await summarizePlan({
            baseUrl: aiBaseUrl,
            apiKey: aiApiKey,
            model: aiModel,
            plan: results.plan.output,
            summary: results.summary.output,
          });
          if (!aiSummary) {
            core.warning("AI response was not valid, skipping AI summary");
          }
        } catch (e) {
          core.warning(`Failed to get AI summary: ${e.message}`);
        }
      }
    }

    await addComment(
      octokit,
      github.context,
      commentTitle,
      directory,
      results,
      changes,
      planLimit,
      conftestLimit,
      skipFormat,
      skipPlan,
      skipConftest,
      isAlarms,
      alarmCoverage,
      aiSummary,
    );
  }

  if (enableDriftOutput) {
    try {
      const payload = buildDriftData(changes, {
        directory,
        isError,
      });
      core.setOutput("drift-output", JSON.stringify(payload));
    } catch (e) {
      core.warning(`Failed to build drift-output output: ${e}`);
    }
  }

  if (isError && !isAllowFailure) {
    let failedCommands = commands
      .filter((c) => !results[c.key].isSuccess)
      .map((c) => c.exec);
    core.setFailed(
      `The following commands failed:\n${failedCommands.join("\n")}`,
    );
  }
};

module.exports = {
  action: action,
  sanitizeInput: sanitizeInput,
  scanPlanForSecrets: scanPlanForSecrets,
  redactSecretsFromPlan: redactSecretsFromPlan,
};
