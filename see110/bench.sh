#!/bin/bash
# How fast this machine reads and writes with each model, with the packaged server and with one built for this very processor.
set -uo pipefail
sudo install -d -m 0777 /srv/model /srv/see/out; O=/srv/see/out/bench.txt; { lscpu | grep -E 'Model name|^CPU\(s\)|Thread'; lscpu | grep -oE 'i8mm|sve2|avx512_vnni|avx512f|avx2|amx_int8|bf16' | sort -u | tr '\n' ' '; echo; } | tee $O
S=ghcr.io/ggml-org/llama.cpp@sha256:997afcc08f53e946733e60c3677171103c47cd0d588b68375f30eca3978a5647
get() { curl -fsSL --retry 4 -o "/srv/model/$1" "https://huggingface.co/unsloth/$2/resolve/$3/$1"; }
get Qwen3.5-9B-Q4_0.gguf Qwen3.5-9B-GGUF 3885219b6810b007914f3a7950a8d1b469d598a5 & get LFM2.5-24B-A2B-UD-Q3_K_XL.gguf LFM2.5-24B-A2B-GGUF aacc77834f6aa568c93b4dbd6d295059736be98c & get Qwen3.5-4B-Q4_0.gguf Qwen3.5-4B-GGUF e87f176479d0855a907a41277aca2f8ee7a09523 &
git clone -q --depth 1 --branch b13728 https://github.com/ggml-org/llama.cpp /srv/model/src; (cd /srv/model/src && K=OFF; [ "$(uname -m)" = aarch64 ] && K=ON; cmake -B b -DGGML_NATIVE=ON -DGGML_CPU_KLEIDIAI=$K -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DCMAKE_BUILD_TYPE=Release >cm.log 2>&1; cmake --build b -j4 --target llama-bench llama-server > mk.log 2>&1; tail -3 cm.log mk.log); wait; ls -la /srv/model | tee -a $O
docker pull -q "$S"; docker run --rm --entrypoint sh "$S" -c 'ls /app | head -60' | tr '\n' ' '
for m in Qwen3.5-4B-Q4_0 Qwen3.5-9B-Q4_0 LFM2.5-24B-A2B-UD-Q3_K_XL; do echo "=== $m, built here" | tee -a $O; timeout 400 /srv/model/src/b/bin/llama-bench -m /srv/model/$m.gguf -p 1024 -n 24 -r 1 -t 4 -ub 512 2>&1 | grep -vE '^$|^load' | tee -a $O; done
cat /srv/model/Qwen3.5-9B-Q4_0.gguf > /dev/null; docker run -d --name m --network host -v /srv/model:/m:ro "$S" -m /m/Qwen3.5-9B-Q4_0.gguf --port 8090 -np 1 -t 4 -c 8192 >/dev/null; sleep 40
echo "=== 9B, the packaged server" | tee -a $O; node -e 'fetch("http://127.0.0.1:8090/completion",{method:"POST",body:JSON.stringify({prompt:"a small house by the sea ".repeat(200),n_predict:24})}).then(r=>r.json()).then(r=>console.log(JSON.stringify(r.timings)))' | tee -a $O; docker logs m 2>&1 | grep -iE 'system_info|CPU' | cut -c1-600 | tee -a $O
{ echo '```'; cat $O; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
