// GH-30, criterion 1: the settings page saves the chosen language.
//
// 1. browser_navigate to {webBaseUrl}/settings
//    assert: [data-testid=locale-select] is visible
// 2. browser_select_option [data-testid=locale-select] "de"
// 3. browser_click [data-testid=save-settings]
//    assert: [data-testid=toast] has the text "Saved"
// 4. browser_take_screenshot: the evidence for this case
