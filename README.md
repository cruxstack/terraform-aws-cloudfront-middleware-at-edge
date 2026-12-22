# terraform-aws-cloudfront-middleware-at-edge

Terraform module to deploy Lambda@Edge middleware for CloudFront: Amazon
Cognito sign-in for a site, and URL rewrites driven by a
[Rego](https://www.openpolicyagent.org/docs/policy-language) policy.

## Features

- Require Cognito sign-in before CloudFront serves a site
- Renew expired sessions with the refresh token, without a new sign-in
- Sign out with one link, which also ends the Cognito session
- Decide who gets in with an optional Rego policy over the user's tokens
- Rewrite or redirect request URLs with a Rego policy
- Cache behaviors for the sign-in routes, ready to add to a distribution
- Runs at the edge, with no servers to manage

## Usage

```hcl
module "cloudfront_middleware_at_edge" {
  source = "github.com/cruxstack/terraform-aws-cloudfront-middleware-at-edge?ref=v2.x.x"

  auth_service_config = {
    cognito_idp_arn           = "arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_EXAMPLE"
    cognito_idp_domain        = "example.auth.us-east-1.amazoncognito.com"
    cognito_idp_client_id     = "example-client-id"
    cognito_idp_client_secret = "example-client-secret"
    cognito_idp_client_scopes = ["openid", "email", "profile"]
    cognito_idp_jwks          = jsondecode(data.http.cognito_jwks.response_body)
  }
}

data "http" "cognito_jwks" {
  url = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE/.well-known/jwks.json"
}
```

Lambda@Edge functions must be created in `us-east-1`, so give the module an
AWS provider for that region. The machine running Terraform needs a
BuildKit endpoint, such as Docker Desktop, OrbStack or `BUILDKIT_HOST`, which
builds the functions. See [`examples/complete`](examples/complete) for a
site on S3 and CloudFront with sign-in.

## Inputs

This module also accepts the [`cloudposse/label/null`](https://registry.terraform.io/modules/cloudposse/label/null/latest) context inputs, such as `name`, `tags` and `context`.

| Name | Description | Type | Default | Required |
| --- | --- | --- | --- | --- |
| `auth_service_config` | Configuration details for the authentication service | `object` | n/a | yes |
| `urlrewrite_service_config` | Configuration details for the URL rewrite service | `object` | `{}` | no |

See the [registry](https://registry.terraform.io/modules/cruxstack/cloudfront-middleware-at-edge/aws/latest?tab=inputs)
for every input.

## Outputs

| Name | Description |
| --- | --- |
| `auth_routes` | CloudFront cache behaviors for the auth routes, each with its Lambda@Edge association. Empty when auth is disabled. |
| `auth_services` | The `check_auth`, `parse_auth`, `refresh_auth` and `revoke_auth` functions: whether each is enabled and its versioned ARN. |
| `urlrewrite_services` | The `rewrite_url` function: whether it is enabled, and its versioned ARN, name and version. |

## Authentication

`auth_service_config` fields:

| Field | Description | Type | Default | Required |
| --- | --- | --- | --- | --- |
| `enabled` | Deploy the auth functions. | `bool` | `true` | no |
| `log_level` | Log level of the functions. | `string` | `"info"` | no |
| `cognito_idp_arn` | ARN of the user pool. | `string` | n/a | yes |
| `cognito_idp_domain` | Domain of the user pool's hosted UI. | `string` | n/a | yes |
| `cognito_idp_jwks` | The user pool's JSON Web Key Set. | `object({ keys = list(map(string)) })` | n/a | yes |
| `cognito_idp_client_id` | ID of the app client. | `string` | n/a | yes |
| `cognito_idp_client_secret` | Secret of the app client. | `string` | n/a | yes |
| `cognito_idp_client_scopes` | OAuth scopes to request. | `list(string)` | n/a | yes |
| `opa_policy_content` | Rego policy that authorizes signed-in users. | `string` | `null` | no |
| `opa_policy_data` | Data passed to the policy as `data`. | `map(string)` | `{}` | no |

The app client needs a secret, the authorization code grant,
`https://<your domain>/_edge/auth/signin` as a callback URL and
`https://<your domain>/` as a sign-out URL.

To wire the functions into a distribution:

- Associate `auth_services.check_auth.fn_arn` with the default cache behavior
  as a `viewer-request` function. Requests without valid Cognito tokens are
  redirected to the hosted UI.
- Add each item of `auth_routes` as an ordered cache behavior. These paths
  never reach the origin, so any origin will do; the example uses a
  placeholder.

The routes:

- `/_edge/auth/signin` completes sign-in and returns the user to the page
  they asked for.
- `/_edge/auth/refresh` trades the refresh token for new tokens when they
  expire. Without a valid refresh token, the user signs in again.
- `/_edge/auth/signout` revokes the refresh token, clears the cookies and
  signs out of Cognito. Link to it to sign users out.

Without `opa_policy_content`, every signed-in user is allowed. A policy must
use Rego v1 syntax and `package auth_at_edge_authz`, and define `results`, a list whose first item
is `{ "allowed": <bool>, "message": <string> }`. The input has `request`
(`host`, `path`, `querystring`, `cookies`) and `tokens` (`idToken`,
`accessToken`, decoded). This policy allows users whose email matches a
pattern in `opa_policy_data`:

```rego
package auth_at_edge_authz

default results := [{"allowed": false, "message": "unauthorized access"}]

results := [{"allowed": true, "message": ""}] if {
    patterns := split(data.email_patterns, ",")
    regex.match(patterns[_], input.tokens.idToken.email)
}
```

```hcl
opa_policy_data = { email_patterns = "@example\\.com$" }
```

## URL rewrites

`urlrewrite_service_config` fields:

| Field | Description | Type | Default |
| --- | --- | --- | --- |
| `enabled` | Deploy the URL rewrite function. | `bool` | `false` |
| `log_level` | Log level of the function. | `string` | `"info"` |
| `policy_content` | Rego policy that rewrites URLs. | `string` | a policy that changes nothing |

The policy must use Rego v1 syntax and `package urlrewriter`, and define `result`, a list whose
first item is applied. The input has `uri`, `uri_parts` (the path split on
`/`) and `querystring`. Each item has `uri`, `querystring` and an optional
`action`: `FORWARD` (the default) rewrites the request, and `REDIRECT_301` or
`REDIRECT_302` redirects the viewer. An empty list leaves the request as is.

```rego
package urlrewriter

default result := []

# serve /docs/ from /docs/index.html
result := [{"uri": concat("", [input.uri, "index.html"]), "querystring": input.querystring}] if {
    endswith(input.uri, "/")
}
```

Associate `urlrewrite_services.rewrite_url.fn_arn` with a cache behavior as a
`viewer-request` or `origin-request` function.

## Upgrading

### From v0.x to v1

- The module needs AWS provider 6.0 or newer.
- The functions run on `nodejs26.x`. Lambda no longer creates or updates
  `nodejs18.x` functions, so v0.x can't deploy them.
- Policies must use Rego v1 syntax; the build fails on older syntax with a
  `rego_parse_error`. `opa fmt --v0-v1 policy.rego` converts a policy.
- Sign-out now ends the Cognito session through its logout endpoint. Add
  `https://<your domain>/` to the app client's sign-out URLs.
- Expired sessions go through `/_edge/auth/refresh` before sign-in. Nothing
  changes if the distribution has every `auth_routes` behavior.

## License

Apache-2.0. See [LICENSE](LICENSE).
