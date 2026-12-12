---
title: Framework corporativo (nucleo)
---
# Framework corporativo (nucleo)

Os serviços Java e Kotlin da organização usam o **nucleo**, o framework interno. Ele muda onde cada fato aparece no código: leia por ele, não pelas convenções do Spring.

## O nome do componente

- O nome do componente é `nucleo.app.name`, no `application.yml` (ou no perfil `application-<ambiente>.yml`). Ele vale sobre o nome do repositório e do artefato do build.
- Sem `nucleo.app.name`, o componente não usa o nucleo: siga as regras gerais.

## Chamadas a outros componentes (CONSUMES)

- Um cliente HTTP é uma interface com `@NucleoClient(service = "<componente>", api = "<api>", version = "v<n>")`. O alvo é o `service`, e a API é `<api>` na versão `version`. Cada método com `@Get`, `@Post`, `@Put` ou `@Delete` é um endpoint (o caminho está na anotação).
- `service` com placeholder (`${...}`) é resolvido em `nucleo.clients.<nome>.service`, no `application.yml`. Sem valor lá, é lacuna.
- `RestTemplate` ou `WebClient` direto não são o padrão da organização: quando aparecerem, registre a chamada se o destino estiver no código, e diga na lacuna que o serviço foge do framework.

## Eventos (PUBLISHES e SUBSCRIBES)

- `@NucleoPublisher(topic = "<tópico>", version = "v<n>")` publica; `@NucleoListener(topic = "<tópico>", group = "<grupo>")` assina.
- O nome do tópico na anotação é o lógico. O tópico físico no broker é `<ambiente>.<tópico>.v<n>`: use o lógico e a versão no grafo, nunca o físico.

## O que não é dependência de negócio

- As bibliotecas `com.exemplo.nucleo:*` (nucleo-core, nucleo-web, nucleo-messaging, nucleo-observability) são o framework. Registre-as como biblioteca usada, não como componente consumido.
- O `nucleo-config-server` e o `nucleo-auth` aparecem em toda configuração: são plataforma. Não proponha CONSUMES para eles a partir da configuração padrão; só quando o código chama uma API deles diretamente.
