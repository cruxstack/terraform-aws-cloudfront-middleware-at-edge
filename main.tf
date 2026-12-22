locals {
  name                       = coalesce(module.this.name, var.name, "cf-middleware-${random_string.mw_service_random_suffix.result}")
  enabled                    = module.this.enabled
  auth_service_enabled       = local.enabled && var.auth_service_config.enabled
  urlrewrite_service_enabled = local.enabled && var.urlrewrite_service_config.enabled

  # tflint-ignore: terraform_unused_declarations
  aws_account_id  = var.aws_account_id != "" ? var.aws_account_id : one(data.aws_caller_identity.current[*].account_id)
  aws_region_name = var.aws_region_name != "" ? var.aws_region_name : one(data.aws_region.current[*].region)
  aws_partition   = one(data.aws_partition.current[*].partition)

  service_config = {
    rewrite_url = {
      enabled = local.urlrewrite_service_enabled
      handler = "index.handle"
      type    = "urlrewrite"
    }
    check_auth = {
      enabled = local.auth_service_enabled
      handler = "index.checkAuthHandler"
      type    = "auth"
    }
    parse_auth = {
      enabled = local.auth_service_enabled
      handler = "index.parseAuthHandler"
      type    = "auth"
    }
    refresh_auth = {
      enabled = local.auth_service_enabled
      handler = "index.refreshAuthHandler"
      type    = "auth"
    }
    revoke_auth = {
      enabled = local.auth_service_enabled
      handler = "index.revokeAuthHandler"
      type    = "auth"
    }
  }

  auth_service_names = toset([for svc_name, svc_opts in local.service_config : svc_name if svc_opts.enabled && svc_opts.type == "auth"])

  auth_service_config = {
    awsRegion               = coalesce(var.auth_service_config.aws_region, local.aws_region_name)
    cognitoIdpArn           = var.auth_service_config.cognito_idp_arn
    cognitoIdpDomain        = var.auth_service_config.cognito_idp_domain
    cognitoIdpJwks          = var.auth_service_config.cognito_idp_jwks
    cognitoIdpClientId      = var.auth_service_config.cognito_idp_client_id
    cognitoIdpClientSecret  = var.auth_service_config.cognito_idp_client_secret
    cognitoIdpClientScopes  = var.auth_service_config.cognito_idp_client_scopes
    redirectPathAuthRefresh = "/_edge/auth/refresh"
    redirectPathAuthSignIn  = "/_edge/auth/signin"
    redirectPathAuthSignOut = "/"
    urlSignOut              = "/_edge/auth/signout"
    logLevel                = var.auth_service_config.log_level
    oidcStateEncryptionKey  = local.enabled ? random_password.auth_service_oidc_state_encrypt_key[0].result : ""
    opaPolicyEnabled        = var.auth_service_config.opa_policy_content != null && var.auth_service_config.opa_policy_content != ""
    opaPolicyData           = var.auth_service_config.opa_policy_data
  }

  auth_service_config_default_opa_policy_content = <<-EOF
    package auth_at_edge_authz
    results := []
  EOF

  urlrewrite_service_names = toset([for svc_name, svc_opts in local.service_config : svc_name if svc_opts.enabled && svc_opts.type == "urlrewrite"])

  urlrewrite_service_config = {
    logLevel = var.urlrewrite_service_config.log_level
  }

  urlrewrite_policy_content = coalesce(
    var.urlrewrite_service_config.policy_content,
    <<-EOF
      package urlrewriter
      result := []
    EOF
  )

  iam_role_attachments = toset(module.this.enabled ? [
    "arn:${local.aws_partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
  ] : [])
}

data "aws_caller_identity" "current" {
  count = module.this.enabled && var.aws_account_id == "" ? 1 : 0
}

data "aws_region" "current" {
  count = module.this.enabled && var.aws_region_name == "" ? 1 : 0
}

data "aws_partition" "current" {
  count = module.this.enabled ? 1 : 0
}

# ====================================================== middleware-services ===

module "mw_service_label" {
  source  = "cloudposse/label/null"
  version = "0.25.0"

  name    = local.name
  context = module.this.context
}

resource "random_string" "mw_service_random_suffix" {
  length  = 6
  special = false
  upper   = false
}

# --------------------------------------------------------------- cf-polices ---

data "aws_cloudfront_response_headers_policy" "cors_preflight_hsts" {
  count = local.enabled ? 1 : 0
  name  = "Managed-CORS-with-preflight-and-SecurityHeadersPolicy"
}

data "aws_cloudfront_origin_request_policy" "all" {
  count = local.enabled ? 1 : 0
  name  = "Managed-AllViewer"
}

data "aws_cloudfront_cache_policy" "disabled" {
  count = local.enabled ? 1 : 0
  name  = "Managed-CachingDisabled"
}

# ---------------------------------------------------------------------- iam ---

resource "aws_iam_role" "this" {
  count = local.enabled ? 1 : 0

  name        = module.mw_service_label.id
  description = ""

  assume_role_policy = jsonencode({
    Version = "2012-10-17",
    Statement = [{
      Effect    = "Allow"
      Principal = { "Service" : ["edgelambda.amazonaws.com", "lambda.amazonaws.com"] }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
    }]
  })

  tags = module.mw_service_label.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_iam_role_policy_attachment" "this" {
  for_each = local.iam_role_attachments

  role       = aws_iam_role.this[0].name
  policy_arn = each.key
}

# ============================================================ auth-services ===

module "mw_auth_service_label" {
  source   = "cloudposse/label/null"
  version  = "0.25.0"
  for_each = local.auth_service_names

  attributes = [each.key]
  context    = module.mw_service_label.context
}

removed {
  from = module.auth_service_code

  lifecycle {
    destroy = false
  }
}

locals {
  auth_service_build_args = {
    SERVICE_CONFIG_ENCODED = base64encode(jsonencode(local.auth_service_config))
    SERVICE_POLICY_ENCODED = base64encode(coalesce(var.auth_service_config.opa_policy_content, local.auth_service_config_default_opa_policy_content))
  }
  auth_service_artifact_path = "${path.module}/dist/auth-${substr(sha256(jsonencode([
    local.auth_service_build_args,
    one(data.buildkit_context.auth_service[*].digest),
  ])), 0, 12)}.zip"
}

data "buildkit_context" "auth_service" {
  count = local.auth_service_enabled ? 1 : 0

  path = abspath("${path.module}/assets/cf-mw-auth")
}

resource "buildkit_artifact" "auth_service" {
  count = local.auth_service_enabled ? 1 : 0

  build_context     = abspath("${path.module}/assets/cf-mw-auth")
  dockerfile        = "Dockerfile"
  target            = "package"
  artifact_src_path = "/tmp/package.zip"
  artifact_src_type = "zip"
  artifact_dst_path = local.auth_service_artifact_path

  build_args = local.auth_service_build_args

  triggers = {
    context = data.buildkit_context.auth_service[0].digest
  }
}

resource "random_password" "auth_service_oidc_state_encrypt_key" {
  count = local.enabled ? 1 : 0

  length  = 32 # 256 bits
  special = true
}

resource "random_string" "auth_service" {
  for_each = local.auth_service_names

  length  = 8
  special = false
  lower   = false
  upper   = true

  keepers = {
    name = each.key
  }
}

resource "aws_lambda_function" "auth_service" {
  for_each = local.auth_service_names

  function_name = "${module.mw_auth_service_label[each.key].id}-${random_string.auth_service[each.key].result}"
  filename      = local.auth_service_artifact_path
  handler       = local.service_config[each.key].handler
  publish       = true
  runtime       = "nodejs26.x"
  timeout       = 5
  role          = aws_iam_role.this[0].arn
  layers        = []

  tags = module.mw_auth_service_label[each.key].tags

  lifecycle {
    create_before_destroy = true
  }

  depends_on = [
    buildkit_artifact.auth_service
  ]
}

resource "aws_lambda_permission" "auth_service_allow_cloudfront" {
  for_each = aws_lambda_function.auth_service

  function_name = each.value.function_name
  statement_id  = "AllowExecutionFromCloudFront"
  action        = "lambda:GetFunction"
  principal     = "edgelambda.amazonaws.com"
}

# ====================================================== urlrewrite-services ===

module "mw_urlrewrite_service_label" {
  source   = "cloudposse/label/null"
  version  = "0.25.0"
  for_each = local.urlrewrite_service_names

  attributes = [each.key]
  context    = module.mw_service_label.context
}

removed {
  from = module.urlrewrite_service_code

  lifecycle {
    destroy = false
  }
}

locals {
  urlrewrite_service_build_args = {
    SERVICE_CONFIG_ENCODED = base64encode(jsonencode(local.urlrewrite_service_config))
    SERVICE_POLICY_ENCODED = base64encode(local.urlrewrite_policy_content)
  }
  urlrewrite_service_artifact_path = "${path.module}/dist/urlrewrite-${substr(sha256(jsonencode([
    local.urlrewrite_service_build_args,
    one(data.buildkit_context.urlrewrite_service[*].digest),
  ])), 0, 12)}.zip"
}

data "buildkit_context" "urlrewrite_service" {
  count = local.urlrewrite_service_enabled ? 1 : 0

  path = abspath("${path.module}/assets/cf-mw-urlrewrite")
}

resource "buildkit_artifact" "urlrewrite_service" {
  count = local.urlrewrite_service_enabled ? 1 : 0

  build_context     = abspath("${path.module}/assets/cf-mw-urlrewrite")
  dockerfile        = "Dockerfile"
  target            = "package"
  artifact_src_path = "/tmp/package.zip"
  artifact_src_type = "zip"
  artifact_dst_path = local.urlrewrite_service_artifact_path

  build_args = local.urlrewrite_service_build_args

  triggers = {
    context = data.buildkit_context.urlrewrite_service[0].digest
  }
}

resource "random_string" "urlrewrite_service" {
  for_each = local.urlrewrite_service_names

  length  = 8
  special = false
  lower   = false
  upper   = true

  keepers = {
    name = each.key
  }
}

resource "aws_lambda_function" "urlrewrite_service" {
  for_each = local.urlrewrite_service_names

  function_name = "${module.mw_urlrewrite_service_label[each.key].id}-${random_string.urlrewrite_service[each.key].result}"
  filename      = local.urlrewrite_service_artifact_path
  handler       = local.service_config[each.key].handler
  publish       = true
  runtime       = "nodejs26.x"
  timeout       = 5
  role          = aws_iam_role.this[0].arn
  layers        = []

  tags = module.mw_urlrewrite_service_label[each.key].tags

  lifecycle {
    create_before_destroy = true
  }

  depends_on = [
    buildkit_artifact.urlrewrite_service
  ]
}

resource "aws_lambda_permission" "urlrewrite_service_allow_cloudfront" {
  for_each = aws_lambda_function.urlrewrite_service

  function_name = each.value.function_name
  statement_id  = "AllowExecutionFromCloudFront"
  action        = "lambda:GetFunction"
  principal     = "edgelambda.amazonaws.com"
}

