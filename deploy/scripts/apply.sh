# usage: apply.sh  (reads /c/carbon-deploy/bp-list.txt; resumes after last applied)
cd /c/carbon
G="git -c user.name=Bowen.Gao -c user.email=bowen@viva"
auto() { # auto-resolve doc/generated files
  for f in $(git diff --name-only --diff-filter=U); do
    case "$f" in
      .ai/*|.claude/*|*AGENTS.md|*CLAUDE.md|*tool-manifest.digest.json|docs/*) git checkout --theirs -- "$f" 2>/dev/null || git rm -q "$f"; git add "$f" 2>/dev/null;;
      *.po) git checkout --ours -- "$f"; git add "$f";;
    esac
  done
  node C:/carbon-deploy/hdr.js $(git diff --name-only --diff-filter=U) >/dev/null 2>&1
  for f in $(git diff --name-only --diff-filter=U); do grep -q '^<<<<<<< ' "$f" || git add "$f"; done
}
while read c; do
  [ -z "$c" ] && continue
  git log --format=%B HEAD -n 80 | grep -q "cherry picked from commit $(git rev-parse $c)" && continue
  s=$(git log -1 --format='%cs %s' $c | cut -c1-90)
  if $G cherry-pick -x $c >/dev/null 2>&1; then echo "OK   $c $s"; continue; fi
  auto
  if [ -z "$(git diff --name-only --diff-filter=U)" ]; then GIT_EDITOR=true $G cherry-pick --continue >/dev/null 2>&1 || $G commit -q --allow-empty -C $c; echo "OK*  $c $s"; continue; fi
  echo "STOP $c $s"; git diff --name-only --diff-filter=U; exit 1
done < /c/carbon-deploy/bp-list.txt
echo ALL_DONE
