package auth_at_edge_authz

test_allows_a_matching_email if {
	results == [{"allowed": true, "message": ""}] with input as {"tokens": {"idToken": {"email": "user@example.com"}}}
		with data.email_patterns as "@acme\\.com$,@example\\.com$"
}

test_denies_other_emails if {
	results == [{"allowed": false, "message": "unauthorized access"}] with input as {"tokens": {"idToken": {"email": "user@other.com"}}}
		with data.email_patterns as "@acme\\.com$,@example\\.com$"
}
