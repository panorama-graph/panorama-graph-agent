---
title: Sistemas legados
description: Siglas e nomes dos sistemas legados (mainframe e pacotes) que aparecem em configurações e clientes, e como cada um entra no grafo. Leia quando encontrar uma sigla de três ou quatro letras como destino de uma chamada ou de uma fila.
load: on-demand
agents: [analyst]
---
# Sistemas legados

Os componentes chamam sistemas que não estão no GitLab. Eles já estão no grafo, publicados pelo catálogo de serviços: reaproveite a chave e não crie outro nó.

| Sigla na configuração | Componente no grafo | Como é chamado |
|---|---|---|
| `SGC` | `component:sgc-credito` | Fila MQ `SGC.REQ.*`, pelo `nucleo-mq-bridge` |
| `CADU` | `component:cadastro-unico` | API REST `cadastro-unico-api` v2 |
| `FATX` | `component:faturamento-x` | Arquivo em lote (não é CONSUMES: registre como lacuna) |

Uma sigla que não está na tabela é lacuna: não deduza o sistema pelo nome.
