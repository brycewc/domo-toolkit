# Domo Toolkit v2.0.0 Release Notes (WIP)

## New Features and Improvements

- Users now support Delete, which opens Transfer Ownership with Delete user after transfer turned on.
- Deleting a scheduled report now lists the card or page it is scheduled on.
- Deleting a scheduled report now lists its recipients under Subscriptions.
- Deleting a scheduled report now shows whether it is active, disabled, or expired.
- Deleting an active scheduled report with recipients now requires a hold.
- Report Builder deliveries no longer support Delete.
- Deleting the only page in an App Studio app or worksheet now offers only the app delete options, with a note that the page can't be deleted on its own.
- Sandbox Repositories now support Delete, listing their content and the instances they are shared with.
- Migrate Content and Remap Columns can now exclude objects from inside a column's references dialog.
- Migrate Content's cross-input collision warning and its dataflows dialog can now exclude those dataflows.
- Warnings that list objects in Migrate Content and Remap Columns now have a button to exclude them.
- Remap Columns now warns when a column being remapped also exists on another input of a downstream dataflow.
- Transfer Ownership and Duplicate User now report a single item that could not be transferred, shared, or added to a group on its own instead of failing every item in its batch.
- Migrate Content, Remap Columns, and Migrate Beast Mode Usage now report a single Beast Mode Domo refuses on its own instead of failing every Beast Mode saved with it.
- Bulk operations and long scans now wait and retry when Domo is rate limiting requests.

## UI Improvements

- Deleting a card that doesn't live anywhere now says which places were checked for it, even when it has Beast Modes or drills to delete.
- The No Dependencies Found message on a delete no longer sits inside the collapsible Warnings section.
- Get Card Pages on a card now lists the workspaces it has been added to, replacing the card's Get Workspaces button.
- Deleting a card now lists the workspaces it has been added to.
- Deleting a card now lists its alerts.
- Alert links now open the alert on its card or dataset.
- Current Context now shows the parent of more objects, such as a card's dataset or custom app, an alert's card or dataset, a subpage's parent page, and a Beast Mode's card when it is saved to one.
- Get Card Pages on other objects, and deleting a page, now offer a Check Workspaces option for the cards involved, including on the toast when no pages are found.
- Once workspaces are checked, cards in a workspace no longer count as orphaned or as cards that only live here.
- Hovering over a cut-off notification now shows its full text.
- Object types in the activity log now show their icon and name in a color per type, with the type key on hover.
- The activity log has new Object ID and Source ID columns, hidden by default and available from the Columns menu.
- Activity log exports now include every column, including hidden ones, plus Object Type and Source Type columns.

## Bug Fixes

- Sandbox Repositories now load their details, so their names show instead of IDs.
- Deleting a dataset or dataflow now lists the alerts on its cards, not just the alerts on the dataset/output datasets.
- A worksheet's owners can now delete its pages without needing the Content Admin grant.
- Get Child Pages now lists every subpage of pages with more than 100 of them.
- Remapping or migrating columns on a pro-code app card no longer resets the card's Code Engine and workflow settings to the app design's.
- Get App Cards and Get Worksheet Cards no longer silently leave out a page that failed to load, and flag it in the list instead.
- Get Card Pages and Get Beast Modes for a whole app or worksheet now warn when a page's cards could not be loaded.
- Exporting the activity log while using the DomoStats dataset now fills in the Source columns.
- Manage Card Owners now shows how many owners each card has.
- Manage Tags now marks datasets whose tags couldn't be read and says why they can't be selected.
- Migrate Content's cross-input collision warning and column references dialog now wrap a long column name instead of running it off the screen.

- Deleting a dataset or dataflow now requires a hold when a Jupyter Workspace uses a dataset the delete removes.
