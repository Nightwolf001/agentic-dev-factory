// TASK-21, criterion 1: the cart shows the total of its lines, tax included.
//
// 1. browser_navigate to {webBaseUrl}/cart?fixture=two-lines
//    assert: [data-testid=cart-line] appears twice
// 2. assert: [data-testid=cart-total] has the text "24.00"
// 3. browser_take_screenshot: the evidence for this case
