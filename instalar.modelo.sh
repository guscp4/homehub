#!/data/data/com.termux/files/usr/bin/bash
# Instala ou atualiza o hub no Termux. Os dados (~/hub/dados.json) mantêm-se.
main() {
  set -e
  export DEBIAN_FRONTEND=noninteractive
  echo "1/4 A atualizar o Termux (pode demorar uns minutos)..."
  pkg update -y </dev/null || true
  apt-get -y -o Dpkg::Options::=--force-confold full-upgrade </dev/null
  echo "2/4 A instalar o Node..."
  apt-get -y install nodejs-lts termux-api </dev/null
  echo "3/4 A instalar o hub..."
  mkdir -p "$HOME/hub" "$HOME/.termux/boot"
  payload | base64 -d | tar -xz -C "$HOME/hub"
  # Arranque com o tablet (precisa da app Termux:Boot) e sempre que o Termux abre
  printf '%s\n' '#!/data/data/com.termux/files/usr/bin/bash' 'exec bash "$HOME/hub/arrancar.sh"' > "$HOME/.termux/boot/hub"
  chmod +x "$HOME/.termux/boot/hub"
  touch "$HOME/.bashrc"
  grep -q 'hub/arrancar.sh' "$HOME/.bashrc" || echo '(bash "$HOME/hub/arrancar.sh" >/dev/null 2>&1 &)' >> "$HOME/.bashrc"
  echo "4/4 A arrancar..."
  pkill -f hub/arrancar.sh || true
  pkill -f 'node server.js' || true
  rm -f "$HOME/hub/a-testar"
  sleep 1
  nohup bash "$HOME/hub/arrancar.sh" >/dev/null 2>&1 &
  sleep 4
  if curl -sf http://localhost:8080/api/state >/dev/null; then
    echo; echo "Pronto! Abre no Chrome: http://localhost:8080"
  else
    echo; echo "O hub nao arrancou. Envia-me esta mensagem:"; cat "$HOME/hub/hub.log"; exit 1
  fi
}
payload() { cat <<'FIM'
@@DADOS@@
FIM
}
main "$@"
