"use strict";

const fs = require("fs");
const path = require("path");
const core = require("@actions/core");
const github = require("@actions/github");
const { when, resetAllWhenMocks } = require("jest-when");
const mock_fs = require("mock-fs");
const { execCommand } = require("../src/command.js");
const { addComment, deleteComment } = require("../src/github.js");
const { getPlanChanges } = require("../src/opa.js");
const { summarizePlan } = require("../src/ai.js");
const {
  getTerragruntVersion,
  useNewTerragruntCli,
} = require("../src/terragrunt.js");
const {
  action,
  sanitizeInput,
  scanPlanForSecrets,
  redactSecretsFromPlan,
} = require("../src/action.js");
const actionDirectory = path.dirname(require.resolve("../src/action.js"));

jest.mock("@actions/core");
jest.mock("@actions/github");
jest.mock("../src/command.js");
jest.mock("../src/github.js");
jest.mock("../src/opa.js");
jest.mock("../src/ai.js");
jest.mock("../src/terragrunt.js");

describe("action", () => {
  afterEach(() => {
    mock_fs.restore();
    delete process.env.GITHUB_WORKSPACE;
  });

  beforeEach(() => {
    jest.resetAllMocks();
    // jest.resetAllMocks() does not clear jest-when's calledWith registry,
    // which would leak input mocks between tests
    resetAllWhenMocks();
    // Default terragrunt version detection to new CLI (>= 0.98.0)
    getTerragruntVersion.mockReturnValue({ major: 0, minor: 99, patch: 0 });
    useNewTerragruntCli.mockReturnValue(true);
    process.env.GITHUB_WORKSPACE = "/mock/workspace";
    mock_fs({
      foo: {
        "prod.tfvars": 'env = "prod"',
        "test.tfvars.json": 'env = "test"',
      },
      bar: {},
    });
  });

  test("default flow", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getBooleanInput)
      .calledWith("enable-drift-output")
      .mockReturnValue(true);
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getMultilineInput)
      .calledWith("terraform-init")
      .mockReturnValue([
        "-backend-config='bucket=some-bucket'",
        "-backend-config='region=ca-central-1'",
      ]);
    when(core.getMultilineInput)
      .calledWith("terraform-plan")
      .mockReturnValue(["-refresh=true", "-var-file='prod.tfvars'"]);

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terraform init -no-color -backend-config='bucket=some-bucket' -backend-config='region=ca-central-1'",
        },
        "foo",
      ],
      [
        {
          key: "validate",
          exec: "terraform validate -no-color",
        },
        "foo",
      ],
      [
        {
          key: "fmt",
          exec: "terraform fmt -check",
        },
        "foo",
      ],
      [
        {
          key: "plan",
          exec: "terraform plan -no-color -input=false -out=plan.tfplan -refresh=true -var-file='prod.tfvars'",
        },
        "foo",
      ],
      [
        {
          key: "show",
          exec: "terraform show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "foo",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "foo",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "foo",
      ],
    ]);
    expect(core.setOutput).toHaveBeenCalledWith(
      "drift-output",
      expect.any(String),
    );
    const payloadArg = core.setOutput.mock.calls[0][1];
    const payload = JSON.parse(payloadArg);

    expect(payload).toHaveProperty("directory", "foo");
    expect(payload).toHaveProperty("status");
    expect(["failed", "has_changes", "no_changes"]).toContain(payload.status);
    expect(payload).toHaveProperty("resources");
    expect(payload.resources).toHaveProperty("created");
    expect(payload.resources).toHaveProperty("updated");
    expect(payload.resources).toHaveProperty("deleted");
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("does not write drift output when disabled", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getMultilineInput)
      .calledWith("terraform-init")
      .mockReturnValue([
        "-backend-config='bucket=some-bucket'",
        "-backend-config='region=ca-central-1'",
      ]);
    when(core.getMultilineInput)
      .calledWith("terraform-plan")
      .mockReturnValue(["-refresh=true", "-var-file='prod.tfvars'"]);
    when(core.getBooleanInput)
      .calledWith("enable-drift-output")
      .mockReturnValue(false);

    await action();

    expect(core.setOutput).not.toHaveBeenCalledWith(
      "drift-output",
      expect.anything(),
    );
  });

  test("terragrunt flow", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("bar");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getBooleanInput).calledWith("terragrunt").mockReturnValue(true);

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terragrunt run -- init -no-color",
        },
        "bar",
      ],
      [
        {
          key: "validate",
          exec: "terragrunt run -- validate -no-color",
        },
        "bar",
      ],
      [
        {
          key: "fmt",
          exec: "terragrunt run -- fmt -check",
        },
        "bar",
      ],
      [
        {
          key: "plan",
          exec: "terragrunt run -- plan -no-color -input=false -out=plan.tfplan",
        },
        "bar",
      ],
      [
        {
          key: "show",
          exec: "terragrunt run -- show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "bar",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "bar",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "bar",
      ],
    ]);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("terragrunt flow with init-run-all", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("bar");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getBooleanInput).calledWith("terragrunt").mockReturnValue(true);
    when(core.getBooleanInput).calledWith("init-run-all").mockReturnValue(true); // Mocking `init-run-all` as true

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terragrunt run --all -- init -no-color",
        },
        "bar",
      ],
      [
        {
          key: "validate",
          exec: "terragrunt run -- validate -no-color",
        },
        "bar",
      ],
      [
        {
          key: "fmt",
          exec: "terragrunt run -- fmt -check",
        },
        "bar",
      ],
      [
        {
          key: "plan",
          exec: "terragrunt run -- plan -no-color -input=false -out=plan.tfplan",
        },
        "bar",
      ],
      [
        {
          key: "show",
          exec: "terragrunt run -- show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "bar",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "bar",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "bar",
      ],
    ]);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("terragrunt flow (legacy < 0.98.0)", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("bar");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getBooleanInput).calledWith("terragrunt").mockReturnValue(true);
    when(core.getBooleanInput)
      .calledWith("init-run-all")
      .mockReturnValue(false);
    getTerragruntVersion.mockReturnValue({ major: 0, minor: 97, patch: 0 });
    useNewTerragruntCli.mockReturnValue(false);

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terragrunt init -no-color",
        },
        "bar",
      ],
      [
        {
          key: "validate",
          exec: "terragrunt validate -no-color",
        },
        "bar",
      ],
      [
        {
          key: "fmt",
          exec: "terragrunt fmt -check",
        },
        "bar",
      ],
      [
        {
          key: "plan",
          exec: "terragrunt plan -no-color -input=false -out=plan.tfplan",
        },
        "bar",
      ],
      [
        {
          key: "show",
          exec: "terragrunt show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "bar",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "bar",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "bar",
      ],
    ]);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("terragrunt flow with init-run-all (legacy < 0.98.0)", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("bar");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getBooleanInput).calledWith("terragrunt").mockReturnValue(true);
    when(core.getBooleanInput).calledWith("init-run-all").mockReturnValue(true);
    getTerragruntVersion.mockReturnValue({ major: 0, minor: 97, patch: 0 });
    useNewTerragruntCli.mockReturnValue(false);

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terragrunt run-all init -no-color",
        },
        "bar",
      ],
      [
        {
          key: "validate",
          exec: "terragrunt validate -no-color",
        },
        "bar",
      ],
      [
        {
          key: "fmt",
          exec: "terragrunt fmt -check",
        },
        "bar",
      ],
      [
        {
          key: "plan",
          exec: "terragrunt plan -no-color -input=false -out=plan.tfplan",
        },
        "bar",
      ],
      [
        {
          key: "show",
          exec: "terragrunt show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "bar",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "bar",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "bar",
      ],
    ]);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("terraform flow with init-run-all", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("bar");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getBooleanInput).calledWith("terragrunt").mockReturnValue(false);
    when(core.getBooleanInput).calledWith("init-run-all").mockReturnValue(true); // Mocking `init-run-all` as true but not terragrunt

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terraform init -no-color",
        },
        "bar",
      ],
      [
        {
          key: "validate",
          exec: "terraform validate -no-color",
        },
        "bar",
      ],
      [
        {
          key: "fmt",
          exec: "terraform fmt -check",
        },
        "bar",
      ],
      [
        {
          key: "plan",
          exec: "terraform plan -no-color -input=false -out=plan.tfplan",
        },
        "bar",
      ],
      [
        {
          key: "show",
          exec: "terraform show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "bar",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "bar",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "bar",
      ],
    ]);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("terragrunt flow with terragrunt-plan options", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("bar");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getBooleanInput).calledWith("terragrunt").mockReturnValue(true);
    when(core.getBooleanInput)
      .calledWith("init-run-all")
      .mockReturnValue(false);
    when(core.getMultilineInput)
      .calledWith("terraform-init")
      .mockReturnValue([]);
    when(core.getMultilineInput)
      .calledWith("terraform-plan")
      .mockReturnValue([]);
    when(core.getMultilineInput)
      .calledWith("terragrunt-plan")
      .mockReturnValue(["--non-interactive", "--log-level=debug"]);

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terragrunt run -- init -no-color",
        },
        "bar",
      ],
      [
        {
          key: "validate",
          exec: "terragrunt run -- validate -no-color",
        },
        "bar",
      ],
      [
        {
          key: "fmt",
          exec: "terragrunt run -- fmt -check",
        },
        "bar",
      ],
      [
        {
          key: "plan",
          exec: "terragrunt run --non-interactive --log-level=debug -- plan -no-color -input=false -out=plan.tfplan",
        },
        "bar",
      ],
      [
        {
          key: "show",
          exec: "terragrunt run -- show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "bar",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "bar",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "bar",
      ],
    ]);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("terragrunt flow with terragrunt-plan and terraform-plan options", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getInput).calledWith("directory").mockReturnValue("bar");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    when(core.getBooleanInput).calledWith("terragrunt").mockReturnValue(true);
    when(core.getBooleanInput)
      .calledWith("init-run-all")
      .mockReturnValue(false);
    when(core.getMultilineInput)
      .calledWith("terraform-init")
      .mockReturnValue([]);
    when(core.getMultilineInput)
      .calledWith("terragrunt-plan")
      .mockReturnValue(["--provider-cache"]);
    when(core.getMultilineInput)
      .calledWith("terraform-plan")
      .mockReturnValue(["-var-file='prod.tfvars'"]);

    await action();

    expect(execCommand.mock.calls.length).toBe(7);
    expect(execCommand.mock.calls).toEqual([
      [
        {
          key: "init",
          exec: "terragrunt run -- init -no-color",
        },
        "bar",
      ],
      [
        {
          key: "validate",
          exec: "terragrunt run -- validate -no-color",
        },
        "bar",
      ],
      [
        {
          key: "fmt",
          exec: "terragrunt run -- fmt -check",
        },
        "bar",
      ],
      [
        {
          key: "plan",
          exec: "terragrunt run --provider-cache -- plan -no-color -input=false -out=plan.tfplan -var-file='prod.tfvars'",
        },
        "bar",
      ],
      [
        {
          key: "show",
          exec: "terragrunt run -- show -no-color -json plan.tfplan | tee plan.json",
          depends: "plan",
          output: false,
        },
        "bar",
      ],
      [
        {
          key: "summary",
          depends: "show",
          exec: "cat plan.json | tf-summarize -md",
        },
        "bar",
      ],
      [
        {
          key: "conftest",
          depends: "show",
          exec: "conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
          output: true,
        },
        "bar",
      ],
    ]);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(0);
    expect(deleteComment.mock.calls.length).toBe(0);
  });

  test("delete comment", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    when(core.getBooleanInput)
      .calledWith("comment-delete")
      .mockReturnValue(true);
    when(core.getInput)
      .calledWith("comment-title")
      .mockReturnValue("blueberries");
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    github.getOctokit.mockReturnValue("octokit");
    github.context = "context";

    await action();

    expect(github.getOctokit.mock.calls.length).toBe(1);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(deleteComment.mock.calls.length).toBe(1);
    expect(deleteComment.mock.calls[0]).toEqual([
      "octokit",
      "context",
      "blueberries",
      "foo",
    ]);
  });

  test("add comment with secret scan enabled", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    getPlanChanges.mockReturnValue({ isChanges: true });
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getBooleanInput).calledWith("secret-scan").mockReturnValue(true);
    when(core.getInput)
      .calledWith("comment-title")
      .mockReturnValue("raspberries");
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    when(core.getBooleanInput).calledWith("skip-fmt").mockReturnValue(false);
    when(core.getBooleanInput).calledWith("skip-plan").mockReturnValue(false);
    when(core.getBooleanInput)
      .calledWith("skip-conftest")
      .mockReturnValue(false);
    github.getOctokit.mockReturnValue("octokit");
    github.context = "context";

    // Mock secret scan to return no secrets
    execCommand.mockImplementation((command) => {
      if (command.key === "secret-scan") {
        return { isSuccess: true, output: "" };
      }
      return { isSuccess: true, output: "{}" };
    });

    await action();

    expect(github.getOctokit.mock.calls.length).toBe(1);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(1);
    expect(addComment.mock.calls[0]).toEqual([
      "octokit",
      "context",
      "raspberries",
      "foo",
      {
        fmt: { isSuccess: true, output: "{}" },
        init: { isSuccess: true, output: "{}" },
        plan: { isSuccess: true, output: "{}" },
        show: { isSuccess: true, output: "{}" },
        summary: { isSuccess: true, output: "{}" },
        validate: { isSuccess: true, output: "{}" },
        conftest: { isSuccess: true, output: "{}" },
      },
      { isChanges: true },
      30000,
      2000,
      false,
      false,
      false,
      undefined,
      {},
    ]);
  });

  test("add comment", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    getPlanChanges.mockReturnValue({ isChanges: true });
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getInput)
      .calledWith("comment-title")
      .mockReturnValue("raspberries");
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    when(core.getBooleanInput).calledWith("skip-fmt").mockReturnValue(false);
    when(core.getBooleanInput).calledWith("skip-plan").mockReturnValue(false);
    when(core.getBooleanInput)
      .calledWith("skip-conftest")
      .mockReturnValue(false);
    github.getOctokit.mockReturnValue("octokit");
    github.context = "context";

    await action();

    expect(github.getOctokit.mock.calls.length).toBe(1);
    expect(getPlanChanges.mock.calls.length).toBe(1);
    expect(addComment.mock.calls.length).toBe(1);
    expect(addComment.mock.calls[0]).toEqual([
      "octokit",
      "context",
      "raspberries",
      "foo",
      {
        fmt: { isSuccess: true, output: "{}" },
        init: { isSuccess: true, output: "{}" },
        plan: { isSuccess: true, output: "{}" },
        show: { isSuccess: true, output: "{}" },
        summary: { isSuccess: true, output: "{}" },
        validate: { isSuccess: true, output: "{}" },
        conftest: { isSuccess: true, output: "{}" },
      },
      { isChanges: true },
      30000,
      2000,
      false,
      false,
      false,
      undefined,
      {},
    ]);
  });

  test("add comment with AI summary", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    getPlanChanges.mockReturnValue({ isChanges: true });
    summarizePlan.mockResolvedValue({
      riskLevel: "LOW",
      summary: "Adds a tag.",
    });
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getBooleanInput)
      .calledWith("summarize-with-ai")
      .mockReturnValue(true);
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    github.getOctokit.mockReturnValue("octokit");
    when(core.getInput).calledWith("ai-base-url").mockReturnValue("https://ai");
    when(core.getInput).calledWith("ai-model").mockReturnValue("model");
    when(core.getInput).calledWith("ai-api-key").mockReturnValue("sk-test");

    await action();

    expect(core.setSecret).toHaveBeenCalledWith("sk-test");
    expect(summarizePlan).toHaveBeenCalledWith({
      baseUrl: "https://ai",
      apiKey: "sk-test",
      model: "model",
      plan: "{}",
      summary: "{}",
    });
    expect(addComment.mock.calls[0][13]).toEqual({
      riskLevel: "LOW",
      summary: "Adds a tag.",
    });
  });

  test("skip AI summary when credentials are missing", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    getPlanChanges.mockReturnValue({ isChanges: true });
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getBooleanInput)
      .calledWith("summarize-with-ai")
      .mockReturnValue(true);
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    github.getOctokit.mockReturnValue("octokit");

    await action();

    expect(summarizePlan).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining("summarize-with-ai requires"),
    );
    expect(addComment.mock.calls[0][13]).toBeUndefined();
  });

  describe("AI summary with secret scanning", () => {
    beforeEach(() => {
      mock_fs({
        foo: {},
        [actionDirectory]: {},
      });
      getPlanChanges.mockReturnValue({ isChanges: true });
      when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
      when(core.getBooleanInput)
        .calledWith("secret-scan")
        .mockReturnValue(true);
      when(core.getBooleanInput)
        .calledWith("summarize-with-ai")
        .mockReturnValue(true);
      when(core.getInput).calledWith("directory").mockReturnValue("foo");
      when(core.getInput).calledWith("github-token").mockReturnValue("token");
      github.getOctokit.mockReturnValue("octokit");
      when(core.getInput)
        .calledWith("ai-base-url")
        .mockReturnValue("https://ai");
      when(core.getInput).calledWith("ai-model").mockReturnValue("model");
      when(core.getInput).calledWith("ai-api-key").mockReturnValue("sk-test");
      summarizePlan.mockResolvedValue({
        riskLevel: "LOW",
        summary: "Adds a tag.",
      });
    });

    test.each([
      ["command failure", { isSuccess: false, output: "scan failed" }],
      ["malformed output", { isSuccess: true, output: "invalid json" }],
      ["invalid finding", { isSuccess: true, output: '{"Raw":123}' }],
      ["missing finding", { isSuccess: true, output: "{}" }],
      ["scanner exception", new Error("trufflehog unavailable")],
    ])("skips AI but posts the normal comment on %s", async (_, scanResult) => {
      execCommand.mockImplementation((command) => {
        if (command.key === "secret-scan") {
          if (scanResult instanceof Error) {
            throw scanResult;
          }
          return scanResult;
        }
        return { isSuccess: true, output: "{}" };
      });

      await action();

      expect(summarizePlan).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalledWith(
        "Secret scan failed, skipping AI summary",
      );
      expect(addComment).toHaveBeenCalledTimes(1);
      expect(addComment.mock.calls[0][13]).toBeUndefined();
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(actionDirectory, "plan.tf"))).toBe(false);
    });

    test("allows AI after a successful scan with no findings", async () => {
      execCommand.mockImplementation((command) => ({
        isSuccess: true,
        output: command.key === "secret-scan" ? "" : "{}",
      }));

      await action();

      expect(summarizePlan).toHaveBeenCalledWith(
        expect.objectContaining({ plan: "{}", summary: "{}" }),
      );
    });

    test("scans both inputs and redacts findings from both outputs", async () => {
      const plan = "plan-only-secret shared-secret";
      const summary = "summary-only-secret shared-secret";
      execCommand.mockImplementation((command) => {
        if (command.key === "secret-scan") {
          const scanInput = fs.readFileSync(
            path.join(actionDirectory, "plan.tf"),
            "utf8",
          );
          expect(scanInput).toBe(`${plan}\n${summary}`);
          return {
            isSuccess: true,
            output: [
              '{"Raw":"plan-only-secret"}',
              '{"Raw":"summary-only-secret"}',
              '{"Raw":"shared-secret"}',
            ].join("\n"),
          };
        }
        return {
          isSuccess: true,
          output:
            command.key === "plan"
              ? plan
              : command.key === "summary"
                ? summary
                : "{}",
        };
      });

      await action();

      expect(summarizePlan).toHaveBeenCalledWith(
        expect.objectContaining({ plan: "*** ***", summary: "*** ***" }),
      );
      const results = addComment.mock.calls[0][4];
      expect(results.plan.output).toBe("*** ***");
      expect(results.summary.output).toBe("*** ***");
    });
  });

  test("failed command", async () => {
    execCommand.mockReturnValue({ isSuccess: false, output: "" });
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput)
      .calledWith("conftest-checks")
      .mockReturnValue(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      );
    await action();

    expect(core.setFailed.mock.calls.length).toBe(1);
    expect(core.setFailed.mock.calls[0][0]).toBe(`The following commands failed:
terraform init -no-color
terraform validate -no-color
terraform fmt -check
terraform plan -no-color -input=false -out=plan.tfplan
terraform show -no-color -json plan.tfplan | tee plan.json
cat plan.json | tf-summarize -md
conftest test plan.json --no-color git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc`);
  });

  test("allowed to fail", async () => {
    execCommand.mockReturnValue({ isSuccess: false, output: "" });
    when(core.getBooleanInput)
      .calledWith("allow-failure")
      .mockReturnValue(true);
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(false);
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getBooleanInput)
      .calledWith("comment-delete")
      .mockReturnValue(false);

    await action();

    expect(core.setFailed.mock.calls.length).toBe(0);
  });

  test("detect terraform_wrapper", async () => {
    execCommand.mockReturnValue({
      isSuccess: false,
      output: "Some command output ::debug::exitcode: 1",
    });
    when(core.getInput).calledWith("directory").mockReturnValue("foo");

    await action();

    expect(core.setFailed.mock.calls.length).toBe(1);
    expect(core.setFailed.mock.calls[0]).toEqual([
      "Error: `hashicorp/setup-terraform` must have `terraform_wrapper: false`",
    ]);
  });

  test("failed directory exists", async () => {
    const directory = "does-not-exist";
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getInput).calledWith("directory").mockReturnValue(directory);

    await action();

    expect(core.setFailed.mock.calls.length).toBe(1);
    expect(core.setFailed.mock.calls[0][0]).toBe(
      `Directory ${directory} does not exist`,
    );
  });

  test("failed validation", async () => {
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getInput).calledWith("github-token").mockReturnValue("false");
    when(core.getInput).calledWith("directory").mockReturnValue("foo");

    await action();

    expect(core.setFailed.mock.calls.length).toBe(1);
    expect(core.setFailed.mock.calls[0][0]).toBe(
      "You must pass a GitHub token to comment on PRs",
    );
  });

  test("alarms flow warns and passes coverage to the comment", async () => {
    const planJson = {
      resource_changes: [
        {
          address: "aws_sqs_queue.jobs",
          mode: "managed",
          type: "aws_sqs_queue",
          change: { actions: ["create"] },
        },
      ],
    };
    execCommand.mockReturnValue({
      isSuccess: true,
      output: JSON.stringify(planJson),
    });
    getPlanChanges.mockReturnValue({ isChanges: true });
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getBooleanInput).calledWith("alarms").mockReturnValue(true);
    when(core.getMultilineInput)
      .calledWith("alarms-ignore")
      .mockReturnValue([]);
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    github.getOctokit.mockReturnValue("octokit");
    github.context = "context";

    await action();

    expect(core.setFailed.mock.calls.length).toBe(0);
    expect(core.warning.mock.calls[0][0]).toBe(
      "No CloudWatch alarm coverage for aws_sqs_queue.jobs (SQS)",
    );
    expect(addComment.mock.calls[0][11]).toBe(true);
    expect(addComment.mock.calls[0][12]).toEqual(
      expect.objectContaining({
        hasGaps: true,
        total: 1,
        uncovered: [
          {
            address: "aws_sqs_queue.jobs",
            type: "aws_sqs_queue",
            service: "SQS",
          },
        ],
      }),
    );
  });

  test("alarms are not checked when the option is off", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    getPlanChanges.mockReturnValue({ isChanges: true });
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getBooleanInput).calledWith("alarms").mockReturnValue(false);
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    github.getOctokit.mockReturnValue("octokit");
    github.context = "context";

    await action();

    expect(core.warning.mock.calls.length).toBe(0);
    expect(addComment.mock.calls[0][11]).toBe(false);
    expect(addComment.mock.calls[0][12]).toEqual({});
  });

  test("skip-plan", async () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "{}" });
    getPlanChanges.mockReturnValue({ isChanges: false });
    when(core.getBooleanInput).calledWith("comment").mockReturnValue(true);
    when(core.getInput).calledWith("directory").mockReturnValue("foo");
    when(core.getInput)
      .calledWith("comment-title")
      .mockReturnValue("raspberries");
    when(core.getInput).calledWith("github-token").mockReturnValue("mellow");
    when(core.getBooleanInput).calledWith("skip-fmt").mockReturnValue(false);
    when(core.getBooleanInput).calledWith("skip-plan").mockReturnValue(true);
    when(core.getBooleanInput)
      .calledWith("skip-conftest")
      .mockReturnValue(false);
    github.getOctokit.mockReturnValue("octokit");
    github.context = "context";

    await action();

    expect(core.setFailed.mock.calls.length).toBe(0);
    expect(addComment.mock.calls.length).toBe(1);
    expect(addComment.mock.calls[0]).toEqual([
      "octokit",
      "context",
      "raspberries",
      "foo",
      {
        fmt: { isSuccess: true, output: "{}" },
        init: { isSuccess: true, output: "{}" },
        plan: { isSuccess: true, output: "" },
        show: { isSuccess: true, output: "" },
        validate: { isSuccess: true, output: "{}" },
        summary: { isSuccess: true, output: "" },
        conftest: { isSuccess: true, output: "" },
      },
      {},
      30000,
      2000,
      false,
      true,
      false,
      undefined,
      {},
    ]);
  });
});

describe("sanitizeInput", () => {
  test("handles empty input", () => {
    expect(sanitizeInput("")).toBe("");
    expect(sanitizeInput(null)).toBe("");
    expect(sanitizeInput(undefined)).toBe("");
    expect(sanitizeInput("", { allowEmpty: false })).toBe(null);
  });

  test("allows valid inputs", () => {
    expect(sanitizeInput("simple-input+@")).toBe("simple-input+@");
    expect(sanitizeInput("path/to/file.txt")).toBe("path/to/file.txt");
    expect(sanitizeInput("config_123.json")).toBe("config_123.json");
    expect(
      sanitizeInput(
        "git@git.i.my-github-url.com:my-org/policy-checks.git//aws_terraform",
      ),
    ).toBe(
      "git@git.i.my-github-url.com:my-org/policy-checks.git//aws_terraform",
    );
  });

  test("sanitizes special characters", () => {
    expect(sanitizeInput("input with spaces")).toBe("inputwithspaces");
    expect(sanitizeInput("file;with|bad&chars$`")).toBe("filewithbadchars");
    expect(sanitizeInput("`rm -rf *`")).toBe("rm-rf");
    expect(
      sanitizeInput(
        "git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc",
      ),
    ).toBe("git::https://github.com/cds-snc/opa_checks.git//aws_terraform?ref=afa12e10676e3c27bd261f6f8998ec7ac56b9cbc");
    expect(
      sanitizeInput('-backend-config="key=aws/backend/default.tfstate"'),
    ).toBe('-backend-config="key=aws/backend/default.tfstate"');
  });

  test("uses custom allowed characters regex", () => {
    expect(
      sanitizeInput("test-file_123.txt", { allowedChars: /[^a-zA-Z0-9.]/g }),
    ).toBe("testfile123.txt");
    expect(sanitizeInput("version-1.2.3", { allowedChars: /[^0-9.]/g })).toBe(
      "1.2.3",
    );
  });
});

describe("scanPlanForSecrets", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    process.env.GITHUB_WORKSPACE = "/mock/workspace";
  });

  afterEach(() => {
    delete process.env.GITHUB_WORKSPACE;
  });

  test("returns successful status when no secrets detected", () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "" });

    const secrets = scanPlanForSecrets("terraform plan output", undefined);

    expect(secrets).toEqual({ isSuccess: true, secrets: [] });
    expect(execCommand).toHaveBeenCalledWith(
      {
        key: "secret-scan",
        exec: expect.stringMatching(
          /trufflehog filesystem plan\.tf --no-verification --config=.*\/secrets\.yml --json --no-update/,
        ),
        output: false,
      },
      expect.any(String), // __dirname from the action
    );
  });

  test("returns secrets when detected", () => {
    const mockOutput =
      '{"Raw":"gcntfy-1234567890123456789012345678901234567890","ExtraData":{"name":"generic-api-key"}}\n{"Raw":"secret-key-abc123","ExtraData":{"name":"another-secret"}}';
    execCommand.mockReturnValue({ isSuccess: true, output: mockOutput });

    const secrets = scanPlanForSecrets(
      "terraform plan with secrets",
      "config/secrets.yml",
    );

    expect(secrets).toEqual({
      isSuccess: true,
      secrets: [
        "gcntfy-1234567890123456789012345678901234567890",
        "secret-key-abc123",
      ],
    });
  });

  test("handles trufflehog scan failure gracefully", () => {
    execCommand.mockReturnValue({ isSuccess: false, output: "scan failed" });

    const secrets = scanPlanForSecrets("terraform plan output", undefined);

    expect(secrets).toEqual({ isSuccess: false, secrets: [] });
  });

  test("uses custom config path when provided", () => {
    execCommand.mockReturnValue({ isSuccess: true, output: "" });

    const secrets = scanPlanForSecrets(
      "terraform plan output",
      "custom-config.yml",
    );

    expect(secrets).toEqual({ isSuccess: true, secrets: [] });
    expect(execCommand).toHaveBeenCalledWith(
      {
        key: "secret-scan",
        exec: expect.stringMatching(
          /trufflehog filesystem plan\.tf --no-verification --config=.*\/custom-config\.yml --json --no-update/,
        ),
        output: false,
      },
      expect.any(String),
    );
  });
});

describe("redactSecretsFromPlan", () => {
  test("returns original plan when no secrets provided", () => {
    const plan = "terraform plan output with sensitive data";

    expect(redactSecretsFromPlan(plan, [])).toBe(plan);
    expect(redactSecretsFromPlan(plan, null)).toBe(plan);
    expect(redactSecretsFromPlan(plan, undefined)).toBe(plan);
  });

  test("redacts single secret from plan", () => {
    const plan =
      "aws_access_key_id = gcntfy-1234567890123456789012345678901234567890";
    const secrets = ["gcntfy-1234567890123456789012345678901234567890"];

    const result = redactSecretsFromPlan(plan, secrets);

    expect(result).toBe("aws_access_key_id = ***");
  });

  test("redacts multiple secrets from plan", () => {
    const plan = `
      aws_access_key_id = gcntfy-1234567890123456789012345678901234567890
      secret_key = secret-abc123
      another_key = gcntfy-1234567890123456789012345678901234567890
    `;
    const secrets = [
      "gcntfy-1234567890123456789012345678901234567890",
      "secret-abc123",
    ];

    const result = redactSecretsFromPlan(plan, secrets);

    expect(result).toContain("aws_access_key_id = ***");
    expect(result).toContain("secret_key = ***");
    expect(result).toContain("another_key = ***");
    expect(result).not.toContain(
      "gcntfy-1234567890123456789012345678901234567890",
    );
    expect(result).not.toContain("secret-abc123");
  });

  test("handles secrets with special regex characters", () => {
    const plan = "password = my.secret+key$with[special]chars";
    const secrets = ["my.secret+key$with[special]chars"];

    const result = redactSecretsFromPlan(plan, secrets);

    expect(result).toBe("password = ***");
  });

  test("redacts all occurrences of same secret", () => {
    const plan = `
      first_occurrence = secret123
      second_occurrence = secret123
    `;
    const secrets = ["secret123"];

    const result = redactSecretsFromPlan(plan, secrets);

    expect(result).toContain("first_occurrence = ***");
    expect(result).toContain("second_occurrence = ***");
    expect(result).not.toContain("secret123");
  });
});
