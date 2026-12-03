// GH-12, criterion 1: a member who signs in lands on the dashboard and sees their name.
// Walked through the Playwright MCP tools; each step names the assertion it checks.
//
// 1. browser_navigate to {webBaseUrl}/sign-in
//    assert: the element #email is visible
// 2. sign in as the account local-member (qa-env.sh login local-member --web; the session is loaded, no value is typed here)
// 3. browser_navigate to {webBaseUrl}/
//    assert: [data-testid=dashboard] is visible
//    assert: [data-testid=member-name] has a non-empty text
// 4. browser_take_screenshot: the evidence for this case
