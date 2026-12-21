# Repeat vehicles in Dealer Check-In

## At the counter

1. Scan the tag or enter the full stock number. Confirm the dealership and price. Keep leading zeros and any letters at the end.
2. If the screen says **Stock number seen before**, check the previous visit with the dealership before starting work.
3. Choose what to do with this visit.

| Situation | Action |
| --- | --- |
| Someone scanned the same tag twice | Choose **Cancel duplicate scan**. Check the existing job on the Work Board. |
| The vehicle came back for free work | Choose **No-charge redo**, then confirm. The job goes on the Work Board for $0. It cannot be billed later from that job. |
| The dealership agreed to pay again | Choose **Get manager approval to bill again**. Enter the name of the person at the dealership who agreed. Have a manager check the stock number, dealership and amount, then enter their own PIN and press **Approve and bill**. |
| The dealership has not agreed to pay again | Cancel the scan and wait for a decision. |

The manager enters their PIN for that visit only. The shared shop PIN cannot authorize a repeat. Managers can see the approving manager and dealership contact in the job’s **Dealer invoice** section.

## If something goes wrong

- **History unavailable** — retry the stock check. Billing pauses until the shop can check both Dealer Check-In and QuickBooks.
- **Another device is checking in the stock** — check the Work Board first. Give the other device time to finish.
- **Queued** — the job exists. Check its invoice status in that job. Starting a new scan could create an extra visit.
- **Needs review** or an unconfirmed result — have a manager compare the job against QuickBooks before taking another billing action. Check the dealer, stock number, service date and price. An old line for this stock alone cannot confirm that the current visit was billed.

## What triggers the warning

Dealer Check-In checks the full stock number across dealerships with no date cutoff. Spaces, hyphens, a leading # and capitalization are ignored. For example, **AB-00152** matches **ab00152**. **AB152** and **AB00152A** are different.

History includes approved shop check-ins and matching lines on non-void QuickBooks invoices for mapped dealerships, including sent and paid invoices. A matching number from another dealership still triggers review. The VIN does not establish a repeat. A separate warning can direct you to an active job already on the Work Board.

An old visit without a recognizable stock number in either system cannot be matched. Invoices created directly in QuickBooks bypass the app’s approval screen.
