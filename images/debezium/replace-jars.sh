#!/usr/bin/env bash
# Puts each library of jars.txt (sha256, directory, Maven path) in place of the
# version Debezium ships. A library that is not there exactly once stops the
# build: the release has changed, and jars.txt has to be read again.
set -euo pipefail

list=$1
home=${KAFKA_HOME:-/kafka}

while read -r sha dir path; do
  file=${path##*/}
  version=$(basename "$(dirname "$path")")
  artifact=$(basename "$(dirname "$(dirname "$path")")")
  suffix=${file#"$artifact-$version"}
  old=()
  for candidate in "$home/$dir/$artifact"-[0-9]*"$suffix"; do
    rest=${candidate##*/"$artifact"-}
    # Without a classifier in the list, one in the name is another library.
    if [[ $suffix == .jar && $rest =~ -(linux|osx|windows)- ]]; then continue; fi
    if [[ -f $candidate ]]; then old+=("$candidate"); fi
  done
  if [[ ${#old[@]} -ne 1 ]]; then
    echo "$dir: ${#old[@]} copies of $artifact$suffix, expected 1" >&2
    exit 1
  fi
  curl -fsSL --retry 3 -o "/tmp/$file" "https://repo1.maven.org/maven2/$path"
  echo "$sha  /tmp/$file" | sha256sum -c --quiet -
  rm "${old[0]}"
  mv "/tmp/$file" "$home/$dir/$file"
  chmod 0644 "$home/$dir/$file"
  echo "$dir: ${old[0]##*/} -> $file"
done < "$list"

# Connect gives every plugin the org.apache.kafka classes of its own libs, so
# the older copy beside the Apicurio converters is never loaded.
rm "$home"/external_libs/apicurio/kafka-clients-3.*.jar
