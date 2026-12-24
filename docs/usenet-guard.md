# The Usenet spending guard

The guard may do one thing without asking: pause SABnzbd when too many articles fail, so a bad provider doesn't use up a paid block. It then checks that the pause worked and tells the Butler.

Failed sign-ins, stalled queues and recoveries are only reported to him. The first healthy check is recorded quietly. A failure wakes him once, and he decides whether to act, ask you or wait. The guard never changes Prowlarr or an indexer, and never decides whether to top up an account.
