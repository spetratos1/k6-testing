# workload/two-files/main.tf
# A second provider-free workload, heavier than workload/hello: it creates
# `resource_count` terraform_data resources rather than one. Still no providers
# (terraform_data is Terraform core), so it downloads nothing and creates no real
# cloud resources — but it makes a larger plan/state, useful for showing that
# different scenarios can drive different workloads with different variables.

terraform {
  required_version = ">= 1.4"
}

variable "resource_count" {
  type    = number
  default = 3
}

resource "terraform_data" "f" {
  count = var.resource_count
  input = "item-${count.index}"
}

output "count" {
  value = length(terraform_data.f)
}
