#!/bin/bash
# The apps, for real, with made-up keys that are easy to spot. Usage: up.sh <app>...
set -euo pipefail
W=/srv/see; sudo install -d -m 0777 $W $W/out; mkdir -p $W/{cfg/{sonarr,radarr,sab,deluge,unmanic},media/{tv,movies},downloads,cache}
key() { sed -n "s/^$1=//p" "$(dirname "$0")/keys.txt"; }
for app in sonarr radarr; do printf '<Config><ApiKey>%s</ApiKey><AuthenticationMethod>External</AuthenticationMethod><AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired><AnalyticsEnabled>False</AnalyticsEnabled><UpdateMechanism>Docker</UpdateMechanism></Config>\n' "$(key $app)" > $W/cfg/$app/config.xml; done
printf '__version__ = 19\n__encoding__ = utf-8\n[misc]\nhost = 0.0.0.0\nport = 8080\napi_key = %s\nnzb_key = 55555555555555555555555555555555\nhost_whitelist = 127.0.0.1, localhost\ninet_exposure = 4\npause_on_post_processing = 0\nhelpfull_warnings = 0\n[servers]\n[[news.example.invalid]]\nname = news.example.invalid\nhost = news.example.invalid\nport = 563\nssl = 1\nconnections = 1\nenable = 0\nusername = robin\npassword = %s\n' "$(key sabnzbd)" "$(key newsserver)" > $W/cfg/sab/sabnzbd.ini
chmod -R 777 $W/{cfg,media,downloads,cache}
"$(dirname "$0")/pull.sh" $(for s in "$@"; do case $s in sonarr|radarr) echo lscr.io/linuxserver/$s:latest ;; sab) echo lscr.io/linuxserver/sabnzbd:latest ;; deluge) echo lscr.io/linuxserver/deluge:latest ;; unmanic) echo josh5/unmanic:0.4.0 ;; esac; done) >/dev/null
E="-e PUID=$(id -u) -e PGID=$(id -g) -e TZ=Etc/UTC"
for s in "$@"; do case $s in
  sonarr) docker run -d --name sonarr -p 8989:8989 $E -v $W/cfg/sonarr:/config lscr.io/linuxserver/sonarr:latest ;;
  radarr) docker run -d --name radarr -p 7878:7878 $E -v $W/cfg/radarr:/config lscr.io/linuxserver/radarr:latest ;;
  sab) docker run -d --name sabnzbd -p 8090:8080 $E -v $W/cfg/sab:/config lscr.io/linuxserver/sabnzbd:latest ;;
  deluge) docker run -d --name deluge -p 8112:8112 $E -v $W/cfg/deluge:/config lscr.io/linuxserver/deluge:latest ;;
  unmanic) docker run -d --name unmanic -p 8888:8888 $E -v $W/cfg/unmanic:/config -v $W/media/tv:/library/tv -v $W/media/movies:/library/movies -v $W/cache:/tmp/unmanic josh5/unmanic:0.4.0 ;;
esac; done >/dev/null
for i in $(seq 60); do ok=1; for s in "$@"; do case $s in sonarr) p=8989 ;; radarr) p=7878 ;; sab) p=8090 ;; deluge) p=8112 ;; unmanic) p=8888 ;; esac; curl -sS -m 5 -o /dev/null "http://127.0.0.1:$p/" 2>/dev/null || ok=0; done; [ $ok = 1 ] && break; sleep 4; done; echo "up: $ok"
case " $* " in *" sab "*) echo "sab: $(curl -sS "http://127.0.0.1:8090/api?mode=get_config&section=misc&keyword=pause_on_post_processing&output=json&apikey=$(key sabnzbd)")" ;; esac
