# Releasing

This guide takes a release from a commit to running hosts. Every deploy names the build it sends after the git tag on
its commit and builds that name into its images, and the consoles show it to signed-in users. So you tag a release
first and deploy it after, in the order below. [tools/release/README.md](../tools/release/README.md) says what each
script checks.

Run every step from your own checkout of this repository, on the commit you deploy. `<ssh-target>` stands for a host's
ssh alias and `<profile>` for the profile whose env file a host runs on, as in [self-hosting.md](self-hosting.md).

## 1. Tag the build

By hand, on the commit you are about to deploy. It must be pushed, and nothing a deploy ships may hold a change git
has not committed: `apps/`, `packages/`, `tools/`, `infra/` and the root's `package.json`, `pnpm-lock.yaml` and
`pnpm-workspace.yaml`. Ignored files, the env files among them, and changes elsewhere, such as `docs/`, do not count.

```sh
node tools/release/tag.mjs
```

It fetches the tags, shows the commit and the tags there are, asks for a name and a message, and asks before it
creates an annotated tag on the commit and pushes it. Any name works within letters, digits and `. _ + / -`, starting
with a letter or a digit and at most 80 characters long (`TAG_NAME_MAX_LENGTH`), such as `qa-build-7`, `v2.4.0` or
`release/2.4`. A name a tag already has on another commit, here or on the remote, is refused. On a commit that
already has an annotated tag, Enter keeps it. A tag also names the release's published images, which take letters,
digits and `. _ -` only, so a name with a `/` or a `+` is tagged but not published, and the `publish-images` run for
that tag fails, saying why. `vX.Y.Z`, such as `v2.4.0`, is the shape a deploy's version list offers.

It worked when it ends with "Pushed <tag> to origin." or, for a tag it kept, "origin already has <tag>."

Pushing the tag starts the `publish-images` workflow, which publishes the manager's and the admin's images under the
tag to `ghcr.io/solar-punk-ltd`, building every image again for every release: `streaming-manager-api`,
`streaming-manager-web`, `streaming-admin-api` and `streaming-admin-web`. This repository has no recipe for running
those images yet. The supported way to deploy is the two deploy scripts below, which build the images on the host.
[tools/release/README.md](../tools/release/README.md) says how the images are published.
The event viewer, stream-event-client, is not released here. It ships as its own image,
`ghcr.io/solar-punk-ltd/stream-event-client:<tag>`, built from a `v*` tag in its own repository.

## 2. Deploy each manager

```sh
./apps/infra-manager/deploy/deploy.sh --host=<ssh-target> --profile=<profile>
```

Once for each host that runs a manager, each with its own profile.
[apps/infra-manager/deploy/README.md](../apps/infra-manager/deploy/README.md) has the details.

## 3. Deploy each admin

```sh
./apps/web2-admin/deploy/deploy.sh --host=<ssh-target> --profile=<profile>
```

Add `--remote-path=<dir>` where that host keeps its checkout elsewhere than `/opt/streaming/streaming-monorepo`.
[apps/web2-admin/deploy/README.md](../apps/web2-admin/deploy/README.md) has the details.

## 4. Check

Every image is built for every release, so each console shows the release that was deployed.

Sign in to each console. The manager's sidebar shows the build's name beside its instance name when one is set, and the admin console's toolbar
shows it beside the account button on a screen wider than a phone's. In the manager, the **Versions** page shows the
release of each stack build, and each deployment's **At a glance** card shows the release its containers run: under
**Player** on a Watch a stream deployment, whose release is the viewer client its viewers load, and under **Release** on
any other. A deployment keeps the build it runs until it is deployed again, so one that has not been redeployed since
the release still shows the build it was made from. The player shows the release it was built as in its QoE overlay,
which `?qoe=1` on a watch URL opens, under the overlay's header as `Player <release>`.

## A deploy without a tag

A deploy of a commit with no tag of its own still names its build:

- the nearest tag before the commit and how many commits past it, `<tag>+<n>`, as `v2.4.0+3`.
- the short commit, as `635b4e175`, when there is no tag behind it at all.
- either of them, or the tag, followed by `-dirty` when the app, `packages/` or the root's install files held a change
  git had not committed.

A deploy run in a terminal on a commit without a tag says so and offers to run the tag script first, then deploys
under the name the new tag gives it. A deploy that runs without a terminal never asks, and deploys under the name
above.

## Fixing a released tag

A fix for a release that is already tagged and deployed is made on the tag, not on `main`, so the fixed release carries
nothing else:

1. Branch off the tag, `git switch -c <branch> <tag>`, and commit the fix there.
2. Push the branch. The tag script takes a commit any branch of the remote holds, so on the branch's last commit run
   step 1 and tag the next release candidate, such as `v2.4.0-rc.8` after `v2.4.0-rc.7`.
3. Deploy that tag as usual, by steps 2 to 4.
4. Bring the commits into `main` through a pull request.

## Removing a mistaken tag

A tag on the wrong commit, or with a name you would rather not keep, goes from your checkout and then from the remote:

```sh
git tag -d <tag>
```

```sh
git push origin :refs/tags/<tag>
```

Name another remote in place of `origin` if you pushed the tag there. A teammate who fetched the tag keeps a copy until
they run `git tag -d <tag>` too, and a deployment built under it shows that name until it is deployed again. The
manager hosts follow the remote's tags at their next stack build: a deleted tag goes from their clones, and a name used
again on another commit moves there with it. Then tag the right commit, by step 1.
