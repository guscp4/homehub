#!/data/data/com.termux/files/usr/bin/bash
# Mantém o servidor do hub ligado. Se já houver um a correr, sai (código 98).
# As chavetas fazem o bash ler o ficheiro todo antes de correr, para poder ser substituído.
{
termux-wake-lock 2>/dev/null
cd "$HOME/hub" || exit 1
while true; do
  node server.js >hub.log 2>&1
  code=$?
  [ $code -eq 98 ] && exit 0
  # Versão nova que falha logo ao arrancar: volta à anterior
  if [ $code -ne 0 ] && [ -f a-testar ] && [ -d anterior ]; then
    cp hub.log hub-erro.log
    for f in anterior/*; do n=$(basename "$f"); cp "$f" "$n.tmp" && mv "$n.tmp" "$n"; done
    rm -f a-testar
  fi
  sleep 3
done
exit 0
}
