# Homehub

Painel para um tablet Android antigo: horas e tempo, tarefas diárias, recados e controlo de um aspirador Roborock/Xiaomi e de um dispensador de comida Xiaomi pela rede de casa, e comando do Spotify (Premium). O tablet mostra a página e corre o servidor (Node, no Termux).

## Instalar
No Termux (versão do F-Droid):

```
curl -fsSL https://raw.githubusercontent.com/guscp4/homehub/main/instalar-hub.sh | bash
```

Depois abre `http://localhost:8080`. As versões seguintes instalam-se nas definições do hub, em "Procurar atualização".

## Segurança
O hub não tem palavra-passe: qualquer pessoa na mesma rede o pode abrir. Não o exponhas à internet. Tarefas, recados e as chaves dos aparelhos e do Spotify ficam só em `dados.json`, no tablet.

## Publicar uma versão
`python construir.py NUMERO "o que mudou"`, seguido de commit e push.
