# Community Marketplace

Browse open Buzz plugins from public Git repositories and add them to Buzz.

## Getting started

1. Turn it on in **Settings → Plugins**, then open **Community Marketplace** from the top bar.
2. Search or filter by category. Choose a plugin to see what it does, what it can access, and who made it.
3. Choose **Add to Buzz** and review the access Buzz shows you. Plugins marked **Verified by Buzz** have been checked; the rest are not reviewed.

---

The listing comes from the public index at `raw.githubusercontent.com/block/buzz-plugins/index`. If it can't be reached, the marketplace shows a snapshot that ships with Buzz and says so. **Add** on the page checks a public GitHub repository for a built manifest and plugin before you ask for it to be listed for everyone, and explains how to share a plugin with this community.

When the community's relay serves git repositories, members can share plugins by keeping them in a repository there. A **From this community** shelf lists the versions an owner or admin of the community approved. A plugin that isn't approved yet shows under **Waiting for approval**, only to the owners and admins and to the member who shares it; an owner or admin opens it and chooses **Approve** or **Decline**, and can withdraw an approval later. Every new version waits for approval again, and the approved one stays on the shelf meanwhile.

An approval is a record in the channel the repository belongs to. The marketplace counts one only when the relay's signed member list names its author as an owner or admin. It controls what the shelf shows, not what a person can install from a link or a folder.

The plugin may connect only to `api.github.com` and `raw.githubusercontent.com`. It runs nothing on your computer and reads none of your files.
