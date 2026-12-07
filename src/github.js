"use strict";

const nunjucks = require("nunjucks");
const commentTemplate = `<!-- terraform-plan: {{ title }}::{{ directory }} -->
## {{ title }}
{% if aiSummary -%}
**{{ riskIcons[aiSummary.riskLevel] }} &nbsp; AI risk assessment:** \`{{ aiSummary.riskLevel }}\`

<p>{{ aiSummary.summary }}</p>

<sub>AI-generated, verify against the plan below.</sub>

{% endif -%}
**{{ "✅" if results.init.isSuccess else "❌" }} &nbsp; Terraform Init:** \`{{ "success" if results.init.isSuccess else "failed" }}\`
**{{ "✅" if results.validate.isSuccess else "❌" }} &nbsp; Terraform Validate:** \`{{ "success" if results.validate.isSuccess else "failed" }}\`
{% if not skipFormat -%}
**{{ "✅" if results.fmt.isSuccess else "❌" }} &nbsp; Terraform Format:** \`{{ "success" if results.fmt.isSuccess else "failed" }}\`
{% endif -%}
{% if not skipPlan -%}
**{{ "✅" if results.plan.isSuccess else "❌" }} &nbsp; Terraform Plan:** \`{{ "success" if results.plan.isSuccess else "failed" }}\`
{% if alarms -%}
**{{ "⚠️" if alarmCoverage.hasGaps else "✅" }} &nbsp; Alarm coverage:** \`{{ (alarmCoverage.uncovered|length ~ " of " ~ alarmCoverage.total ~ " new resources have no alarms") if alarmCoverage.hasGaps else ("all " ~ alarmCoverage.total ~ " new resources covered") }}\`
{% endif -%}
{% if not skipConftest -%}
**{{ "✅" if results.conftest.isSuccess else "❌" }} &nbsp; Conftest:** \`{{ "success" if results.conftest.isSuccess else "failed" }}\` 

{% endif -%}
{% endif -%}
{% if not results.init.isSuccess -%}

<details>
<summary>Show Init results</summary>

{{ initFence }}sh
{{ initOutput|safe }}
{{ initFence }}

</details>

{% endif -%}
{% if not results.validate.isSuccess -%}
<details>
<summary>Show Validate results</summary>

{{ validateFence }}sh
{{ validateOutput|safe }}
{{ validateFence }}

</details>

{% endif -%}
{% if not results.fmt.isSuccess and format|length -%}
**🧹 &nbsp; Format:** run \`terraform fmt\` to fix the following: 
{{ formatFence }}sh
{{ format|safe }}
{{ formatFence }}
{% endif -%}

{% if not skipPlan -%}
{% if changes.isDeletes -%}
**⚠️ &nbsp; Warning:** resources will be destroyed by this change!
{% endif -%}

{% if changes.isChanges -%}
\`\`\`terraform
Plan: {{ changesLine }}
\`\`\`

<details>
<summary>Show summary</summary>

{{ summaryOutput }}

</details>


{% endif -%}

{% if plan|length >= planLimit -%}
**✂ &nbsp; Warning:** plan has been truncated! See the [full plan in the logs]({{ runLink }}).
{% endif -%}
<details>
<summary>Show plan</summary>

{{ planFence }}terraform
{{ plan|safe|truncate(planLimit) }}
{{ planFence }}

</details>

{% if not skipConftest and conftestOutput -%}
<details>
<summary>Show Conftest results</summary>

{{ conftestFence }}sh
{{ conftestOutput|safe|truncate(conftestLimit) }}
{{ conftestFence }}

</details>
{% endif -%}
{% if alarms and alarmCoverage.hasGaps %}
**⚠️ &nbsp; Alarm coverage:** the following new resources have no CloudWatch alarm pointing at them.

| Resource | Service |
| --- | --- |
{% for resource in alarmCoverage.uncovered -%}
| \`{{ resource.address }}\` | {{ resource.service }} |
{% endfor %}
{% endif -%}
{% endif -%}`;

/**
 *
 * @param {*} resources
 * @returns
 */
const generateChangesLine = (changes) => {
  if (Object.keys(changes).length === 0) {
    return "";
  }
  const resources = changes.resources;
  let result = "";

  if (resources.import > 0) {
    result += `${resources.import} to import, `;
  }

  if (resources.move > 0) {
    result += `${resources.move} to move, `;
  }

  result += `${resources.create} to add, ${resources.update} to change, ${resources.delete} to destroy`;

  return result;
};

/**
 * Adds a comment to the Pull Request with the Terraform plan changes
 * and result of the format/validate checks.
 * @param {Object} octokit GitHub API object
 * @param {Object} context GitHub context for the workflow run
 * @param {String} title Comment heading
 * @param {Object} results Results for all the Terraform commands
 * @param {Object} changes Resource and output changes for the plan
 * @param {number} planLimit the number of characters to render
 * @param {number} conftestPlanLimit the nubmer of characters to render
 * @param {boolean} skipFormat Skip runnting terraform fmt check
 * @param {boolean} skipPlan Skip the rendering of the plan output
 * @param {boolean} skipConftest Skip the conftest step
 * @param {boolean} alarms Render the CloudWatch alarm coverage check
 * @param {Object} alarmCoverage Alarm coverage summary from getAlarmCoverage
 * @param {Object} aiSummary Optional AI risk assessment from summarizePlan
 */
const addComment = async (
  octokit,
  context,
  title,
  directory,
  results,
  changes,
  planLimit,
  conftestLimit,
  skipFormat,
  skipPlan,
  skipConftest,
  alarms,
  alarmCoverage,
  aiSummary,
) => {
  const normalizeLineEndings = (text) => (text || "").replace(/\r\n?/g, "\n");
  const longestRun = (text, char) => {
    let longest = 0;
    let current = 0;
    for (const c of text) {
      if (c === char) {
        current += 1;
        if (current > longest) {
          longest = current;
        }
      } else {
        current = 0;
      }
    }
    return longest;
  };
  const codeFenceFor = (text) => {
    const normalized = normalizeLineEndings(text);
    const backtickSize = Math.max(3, longestRun(normalized, "`") + 1);
    const tildeSize = Math.max(3, longestRun(normalized, "~") + 1);

    if (backtickSize <= tildeSize) {
      return "`".repeat(backtickSize);
    }
    return "~".repeat(tildeSize);
  };
  const escapeMarkdownInline = (text) =>
    normalizeLineEndings(text).replace(/([\\`*_{}[\]()#+\-.!|>])/g, "\\$1");

  const initOutput = normalizeLineEndings(results.init?.output);
  const validateOutput = normalizeLineEndings(results.validate?.output);
  const format = normalizeLineEndings(
    cleanFormatOutput(results.fmt?.output || ""),
  );
  const plan = skipPlan
    ? ""
    : normalizeLineEndings(removePlanRefresh(results.plan?.output || ""));
  const conftestOutput = normalizeLineEndings(results.conftest?.output);
  const summaryOutput = escapeMarkdownInline(results.summary?.output || "");
  const comment = nunjucks.renderString(commentTemplate, {
    changes: changes,
    changesLine: generateChangesLine(changes),
    plan: plan,
    planFence: codeFenceFor(plan),
    conftestOutput: conftestOutput,
    conftestFence: codeFenceFor(conftestOutput),
    format: format,
    formatFence: codeFenceFor(format),
    results: results,
    initOutput: initOutput,
    validateOutput: validateOutput,
    initFence: codeFenceFor(initOutput),
    validateFence: codeFenceFor(validateOutput),
    summaryOutput: summaryOutput,
    summaryFence: codeFenceFor(summaryOutput),
    title: title,
    directory: directory,
    planLimit: planLimit,
    conftestLimit: conftestLimit,
    skipFormat: skipFormat,
    skipPlan: skipPlan,
    skipConftest: skipConftest,
    alarms: alarms,
    alarmCoverage: alarmCoverage || {},
    aiSummary: aiSummary && {
      ...aiSummary,
      summary: aiSummary.summary.replace(/[\r\n]+/g, " "),
    },
    riskIcons: { LOW: "🟢", MEDIUM: "🟡", HIGH: "🟠", CRITICAL: "🔴" },
    runLink: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`,
  });
  await octokit.rest.issues.createComment({
    ...context.repo,
    issue_number: context.payload.pull_request.number,
    body: comment,
  });
};

/**
 * Deletes a comment made by the action on the PR.
 * @param {Object} octokit GitHub API object
 * @param {Object} context GitHub context for the workflow run
 * @param {String} title Heading of the comment to delete
 */
const deleteComment = async (octokit, context, title, directory) => {
  // Get all existing comments: this must be paginated since a PR can easily
  // have more than one page of comments, which would hide the bot's comments.
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    ...context.repo,
    issue_number: context.payload.pull_request.number,
    per_page: 100,
  });

  // Find the bot's comments.  There can be more than one if a previous run
  // failed to delete them, so all matches are removed.
  const marker = `<!-- terraform-plan: ${title}::${directory} -->`;
  const staleComments = comments.filter(
    (comment) =>
      comment.user.type === "Bot" && comment.body.indexOf(marker) > -1,
  );
  for (const comment of staleComments) {
    console.log(`Deleting comment '${title}: ${comment.id}'`);
    await octokit.rest.issues.deleteComment({
      ...context.repo,
      comment_id: comment.id,
    });
  }
};

/**
 * Removes the Terraform refresh output from a plan.
 * @param {String} plan Terraform plan output
 * @returns {String} Terraform plan with the refresh output stripped
 */
const removePlanRefresh = (plan) => {
  const startTokens = [
    "No changes. Infrastructure is up-to-date",
    "Resource actions are indicated with the following symbols",
    "Changes to Outputs",
    "Terraform will perform the following actions:",
  ];

  // This will only strip the first refresh token it finds in the plan ouput
  for (let token of startTokens) {
    let index = plan.indexOf(token);
    if (index > -1) {
      plan = plan.substring(index);
      break;
    }
  }
  return plan;
};

/**
 * Remove all lines from a block text that doesn't end with *.tf.
 * This is used to remove errors from the terrform fmt output.
 * @param {String} format Output from the terraform fmt
 * @returns Terraform fmt output with only *.tf filenames.
 */
const cleanFormatOutput = (format) => {
  return format
    .split("\n")
    .filter((line) => line.match(/^.*\.tf$/))
    .join("\n");
};

module.exports = {
  addComment: addComment,
  cleanFormatOutput: cleanFormatOutput,
  deleteComment: deleteComment,
  removeRefreshOutput: removePlanRefresh,
  commentTemplate: commentTemplate,
};
