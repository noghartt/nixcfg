# A provider-free stack for testing the `infra` app itself offline (checks.infra-app): one
# sensitive variable, local state, a built-in resource.
{ infraLib, ... }:
{
  infra = {
    stack.description = "infra app test fixture";
    variables.greeting = {
      reference = "op://Infra/fixture/greeting";
      sensitive = true;
    };
    state.backend = "local";
    tofu.resource.terraform_data.greeting.input = infraLib.tf.var "greeting";
  };
}
