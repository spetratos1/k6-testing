# workload/hello/main.tf
# Minimal, deterministic, provider-free workload for the lifecycle smoke test.
# `terraform_data` is built into Terraform core (>= 1.4), so `terraform init`
# downloads no providers and the run creates no real cloud resources — fast,
# free, and safe to apply and destroy against a live org. A fresh workspace
# always has one change to apply, so the apply phase is exercised.

terraform {
  required_version = ">= 1.4"
}

variable "nonce" {
  type    = string
  default = "k6-tfe-capacity"
}

resource "terraform_data" "hello" {
  input = var.nonce
}

output "nonce" {
  value = terraform_data.hello.output
}
