# Capturadora collector (throwaway branch): https://capturas.<domain>, where the Capturadora de
# trámite app (apps/desktop/src/capturadora) sends what it records. A plain container next to
# Coolify on the production server, deployed over SSH from this checkout like the webhook
# ingester (../terraform/webhook_ingester.tf), with its own Terraform state so that the main
# state never learns about it: `./tf.sh apply` here, `./tf.sh destroy` to remove it.
#
# The data stays on the server in /data/sa/capturadora/data/<client ip>/<install id>/.

terraform {
  required_version = ">= 1.6.0"
  # The path is given by tf.sh (outside the repository: the state holds the SSH key).
  backend "local" {}
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "main_state" {
  description = "The main stack's state (infra/terraform/terraform.tfstate in the unlocked main checkout)."
  type        = string
}

variable "domain" {
  type    = string
  default = "spainassist.es"
}

# From ../terraform/terraform.tfvars (passed with -var-file).
variable "aws_access_key_id" {
  type      = string
  sensitive = true
}

variable "aws_secret_access_key" {
  type      = string
  sensitive = true
}

provider "aws" {
  region     = "us-east-1"
  access_key = var.aws_access_key_id
  secret_key = var.aws_secret_access_key
}

data "terraform_remote_state" "main" {
  backend = "local"
  config  = { path = var.main_state }
}

locals {
  host = "capturas.${var.domain}"
  # aws_route53_zone.main in ../terraform/dns.tf.
  zone_id = "Z0179001KEZ24N44HX9L"
  ipv4    = data.terraform_remote_state.main.outputs.ipv4_address
  ipv6    = cidrhost(data.terraform_remote_state.main.outputs.ipv6_address, 1)
  # Ships in the app (COLLECTOR_KEY in apps/desktop/src/capturadora/main/index.ts): it only
  # keeps random scanners out.
  key = "capturadora-7f3c1e9a5b2d4086"

  dir = "/data/sa/capturadora"
  src = "${path.module}/../../services/capturadora-collector/src"
  files = {
    "compose.yaml" = templatefile("${path.module}/compose.yaml.tftpl", { host = local.host })
    "package.json" = jsonencode({ type = "module" })
    "src/main.ts"  = file("${local.src}/main.ts")
    ".env"         = "CAPTURADORA_KEY=${local.key}\n"
  }
}

resource "aws_route53_record" "a" {
  zone_id = local.zone_id
  name    = local.host
  type    = "A"
  ttl     = 300
  records = [local.ipv4]
}

resource "aws_route53_record" "aaaa" {
  zone_id = local.zone_id
  name    = local.host
  type    = "AAAA"
  ttl     = 300
  records = [local.ipv6]
}

resource "terraform_data" "collector" {
  triggers_replace = [local.ipv4, sha256(join("\n", values(local.files)))]

  connection {
    type        = "ssh"
    host        = local.ipv4
    user        = "root"
    private_key = data.terraform_remote_state.main.outputs.ssh_private_key
  }

  provisioner "remote-exec" {
    # The container runs as node (uid 1000).
    inline = ["mkdir -p ${local.dir}/src ${local.dir}/data", "chown 1000:1000 ${local.dir}/data", "chmod 700 ${local.dir}/data"]
  }

  provisioner "file" {
    content     = local.files["compose.yaml"]
    destination = "${local.dir}/compose.yaml"
  }

  provisioner "file" {
    content     = local.files["package.json"]
    destination = "${local.dir}/package.json"
  }

  provisioner "file" {
    content     = local.files["src/main.ts"]
    destination = "${local.dir}/src/main.ts"
  }

  provisioner "file" {
    content     = local.files[".env"]
    destination = "${local.dir}/.env"
  }

  provisioner "remote-exec" {
    inline = [
      "set -eu",
      "chmod 600 ${local.dir}/.env",
      "docker compose --project-directory ${local.dir} up -d --force-recreate --wait --wait-timeout 120",
    ]
  }

  depends_on = [aws_route53_record.a, aws_route53_record.aaaa]
}

output "url" {
  value = "https://${local.host}"
}

output "data_dir" {
  value = "root@${local.ipv4}:${local.dir}/data"
}
