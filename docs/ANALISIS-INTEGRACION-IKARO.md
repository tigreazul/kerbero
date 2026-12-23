# Análisis: integración opcional Kerbero → IKARO

> Fecha: 2026-11-28 · Estado: análisis (sin cambios de código en ningún repo)
> Base: árbol de trabajo de CEREBRO, BACKEND y FRONTEND al 2026-11-28 (incluye migración 0015 / P-36g / P-37a sin commit).

## Objetivo del dueño

1. Kerbero sigue igual: contexto por proyecto o entorno, con sus propios modelos (local, Claude, Codex).
2. IKARO guarda el **contexto de los proyectos**, no las conversaciones: de qué trata, estado, último commit y qué falta.
3. Desde Telegram u otro canal: «¿en qué estoy?», «¿cómo va X?», «¿último commit de X?» → contexto actual. Aprende poco a poco y no olvida.
4. Conexión **opcional**: Kerbero se distribuye a otros devs que no tienen IKARO.
5. Cada uno usa su propio LLM: Kerbero usa sus CLIs; IKARO usa su pool (OpenAI u Ollama).

## Hechos verificados que deciden el diseño

| # | Hecho | Dónde | Consecuencia |
|---|---|---|---|
| 1 | Las preguntas solo encuentran evidencia (`events.evidence = 1`) | `CEREBRO/internal/store/search.go:100-110` | Guardar estado = `Capture` → `Save{SourceEventID}` (patrón de `/lugar`, `orchestrator/places.go:433-500`). `AddDocument` no sirve: los fragmentos no tienen FTS ni nadie los lee |
| 2 | `Save` con identidad `titulo` + `sustituir` versiona: el mismo valor solo reafirma; un valor distinto crea una versión nueva y cierra la anterior | `store/nodes.go:104-292` | «Estado de X» da el vigente y conserva la historia. El valor debe ser determinista (sin «hace 3 h») |
| 3 | `Capture` no deduplica | `store/repos.go:59-66` | Quien ingiere compara el valor con `Current()` antes de capturar |
| 4 | Token de la 8787 = un único Bearer que además administra los LLM (`POST/PATCH/DELETE /v1/llm/models`) | `gateway/gateway.go:149,194-203`, `gateway/llm.go:68-91` | No dar ese token a Kerbero |
| 5 | La 8787 «no cambia» (interpretación: probablemente significa que P-35 no la tocó; `gateway.go` dice que la búsqueda es «para otros proyectos») | `CEREBRO/CLAUDE.md:18` | Una ruta nueva en la 8787 no está prohibida de forma explícita, pero choca con ese espíritu. La nota de «Principios» de la opción A depende de esta lectura |
| 5b | Los jobs del scheduler se registran directo sobre el orquestador, sin `Serial`; existe `Serial.Run(fn)` | `cmd/ikarod/main.go:398-409`, `gateway/turn.go:242` | Un job de importación que escriba dentro de `Serial` necesita pasarle `turns` al job: un cambio de cableado pequeño |
| 5c | No hay CHECK sobre `origin` en las migraciones; `fragments` no tiene FTS; `AddDocument` no tiene llamador en producción | `store/migrations/*.sql`, `store/repos.go:22-26` | El origen nuevo `kerbero` es una constante. Para el panel o la exportación, revisar si hay listas cerradas de orígenes |
| 6 | Ámbito por defecto `personal` | `configs/ikaro.yaml:33`, `orchestrator/direct.go:35-48` | Las preguntas libres no ven `proyectos/*`: hace falta una intención «proyecto» que fuerce el ámbito |
| 7 | `answerFromMemory` ignora la abstención (solo mira `len(Hits)==0`) | `orchestrator/recall.go:135` | Respuestas flojas con resultados irrelevantes |
| 8 | Origen vacío = `usuario`; si lo vigente es del dueño, lo automático no lo pisa (`ErrOwnerDecision`) | `memory/records.go:183`, `store/nodes.go:194` | Origen nuevo `kerbero`. «El dueño manda» es correcto |
| 9 | Las lápidas solo frenan copias con fecha ≤ al corte | `store/migrations/0012_tombstone_same_second.sql:11` | Un snapshot reenviado tras un olvido **reaparece** → silenciado por proyecto en IKARO |
| 10 | El motor de Kerbero no tiene cliente HTTP; `save_git_summary` es el punto de enganche | `engine/Cargo.toml`, `engine/src/main.rs:185`, `gitbg.rs:94`, `agent.rs:563` | Exportar sin red es lo más barato y seguro |
| 11 | Fases nuevas de IKARO requieren el Sí del dueño; el siguiente id libre es P-71 | `CEREBRO-IKARO/docs/plan-cierre-pendientes.md:183` | Abrir P-71 |

## Opciones evaluadas (puntuación 1-5 estimada por un solo revisor; en costo y esfuerzo, 5 = más barato)

> **Costo en IKARO**: las tres opciones requieren una **fase nueva en IKARO**: una migración, una intención en el orquestador y un cambio en el camino del olvido. Lo que se añade es aditivo, pero sí toca componentes del núcleo. Solo el lado de Kerbero es pequeño y queda aislado.

| Criterio | A. Push HTTP (ruta nueva en 8787 + outbox) | B. Manifiesto local leído por IKARO | C. Híbrido (B o A + digest LLM + lectura de vuelta) |
|---|---|---|---|
| Objetivos | 4 | 4 | 4.5 |
| Opcional / sin impacto para otros devs | 4 | **5** | 3.5 |
| Estabilidad | 3.5 | **4.5** | 3.5 |
| Escalabilidad (VPS F5, varias máquinas) | 4 | 2.5 | 4 |
| Principios de IKARO | 3 | **4.5** | 3 |
| Costo de tokens | 5 | 5 | 4.5 |
| Esfuerzo | 3 | 3.5 | 2.5 |

Las tres comparten la pieza que de verdad cumple el objetivo 3: una **intención «proyecto»** en IKARO (por regla, con ámbito forzado, lo más reciente primero y plantilla de 0 tokens).

## Recomendación: «contrato primero, núcleo como único escritor»

v1 = **B**, detrás de una interfaz `ProjectSource` en IKARO, de modo que en F5 (VPS) se pueda añadir un transporte HTTP de solo ingesta sin rediseñar.

- **Sentido único Kerbero → IKARO.** Kerbero nunca borra ni olvida nada en IKARO. En la v1 no hay lectura de vuelta. **Esto recorta el alcance**: el pedido inicial era compartir datos en ambos sentidos. La lectura de vuelta, IKARO → agente de Kerbero, queda para una fase posterior con un MCP de solo lectura configurado solo en la máquina del dueño. Lo decide el dueño.
- **Kerbero: «Exportar contexto de proyectos»**
  - Genérico: no menciona IKARO; apagado por defecto; opt-in por entorno o proyecto.
  - Escribe `kerbero.manifest/v1` en JSON (0600, escritura atómica) en su carpeta de datos.
  - Ficha determinista sin LLM: metadatos, git por tramos, último commit, commits desde un cursor y señales de pendientes.
  - Nunca incluye diffs, `agent_messages`, rutas absolutas ni títulos de sesión.
  - Se dispara tras `save_git_summary` y con un barrido periódico.
- **IKARO: job `kerbero.import`** (`internal/integrations/kerbero`)
  - Lee el manifiesto y hace `Capture` → `Save` con origen `kerbero`.
  - Títulos «Kerbero · estado/último commit/pendiente · <nombre>».
  - Libro de ingesta (migración 0016: solo hashes e ids).
  - Escribe dentro de `Serial`; sin configurar, no hace nada.
- **IKARO: intención «proyecto»**
  - Ámbito `proyectos/*` y, si hay mapeo, `trabajo/*`.
  - Respuesta por plantilla «según Kerbero, actualizado <fecha>»; la prosa con el pool de IKARO solo si se pide.
- **Olvido**: silenciado por proyecto, más el arreglo de la abstención en `recall.go:135`.
- **LLM**: ingesta y respuesta a 0 tokens. Cada lado paga su propio LLM opcional.

## Decisión tomada (2026-11-29): HTTP push, cerebro central

El dueño usa una Mac mini y una MacBook Pro, y quiere un solo cerebro central. El manifiesto en archivo no alcanza, porque solo sirve en la misma máquina. Lo decidido:

- **Transporte**: HTTP push con el mismo contrato `kerbero.manifest/v1`, que sigue siendo el que procesa IKARO.
- **Hub propuesto**: ikarod en la Mac mini (encendida siempre). La MacBook llega por una red privada (Tailscale o WireGuard).
- **Kerbero en la Mac mini**: usa `127.0.0.1`.
- **Ruta de ingesta**: un listener aparte, solo para ingesta, nunca la 8787 actual. Va con token por dispositivo, revocable, con permiso único `ingest:projects`, y escucha solo en loopback y en la interfaz de la red privada.
- **Kerbero**: un destino configurable (URL + token en el llavero de macOS), una cola de salida con llave de idempotencia y un `machine_id` por instalación.
- **Identidad de proyecto**: `project_uid` derivado de la URL normalizada del remoto (el mismo repo en las dos Macs es un solo proyecto). Sin remoto, la identidad cae en `machine_id` + ruta.
- **Conflictos entre Macs**: gana el commit más reciente. Se guarda la máquina de origen para responder «último trabajo en la MacBook».

## Decisiones del dueño

1. **Transporte v1**: (a) manifiesto en archivo ⭐ · (b) HTTP nuevo con token propio · (c) los dos.
2. **Abrir P-71** «Fuentes externas: proyectos desde Kerbero»: (a) ya, después de commitear el árbol de trabajo actual ⭐ · (b) después de la etapa 5.
3. **Mapeo entorno → ámbito y proyectos de trabajo**
   - Mapeo: (a) cada entorno de Kerbero se asigna explícitamente a una raíz (`proyectos` o `trabajo`) y el slug sale del nombre del proyecto ⭐ · (b) por proyecto · (c) los dos (el entorno por defecto, el proyecto lo puede sobreescribir).
   - Trabajo o clientes: (a) no se comparten · (b) en `trabajo/<slug>` sin asuntos de commit ⭐ · (c) completos. Con «ámbitos sin candado», la prosa sobre `trabajo/*` puede salir a OpenAI.
4. **Fuente de «qué falta»**: (a) señales git y notas de Kerbero · (b) además, checklists del repo (`docs/CHECKLIST*.md`, `TODO.md`, contando los `[ ]`) ⭐ · (c) resumen LLM.
5. **Respuesta en Telegram**: (a) plantilla ⭐ · (b) más prosa bajo pedido ⭐ · (c) digest diario opcional.

## Huecos abiertos

- Notas por Telegram dirigidas a un proyecto («anota en kerbero: falta X») sin cambiar `/ambito`: es el núcleo de «aprender poco a poco».
- Proyectos que no están en Kerbero, o Kerbero cerrado varios días: ¿ikarod lee `git log` como respaldo?
- Permisos de macOS para que ikarod lea la carpeta de datos de Kerbero o `/Volumes/*` (sin comprobar).
- Exportación y respaldo: ¿entran el libro de ingesta y el silenciado? Hay que evitar que algo reaparezca al restaurar.
- Resolver el nombre «X»: alias, ambigüedad y choque con ámbitos automáticos (`store/autoscope.go:139-146`).
- Cómo se ven el origen `kerbero` y los títulos «Kerbero ·» en el panel (`/v1/memories`, `/v1/changes`).
- Pruebas de contrato entre repos (fixtures compartidos) y pruebas de invariantes.
- Identidad estable de proyecto entre máquinas: Kerbero no guarda la URL del remoto; un `project_uid` basado en el remoto la necesita.
- Zona horaria: fechas en `America/Lima` y «hace X» calculado al responder.

## Fases tentativas (cada una con su commit y el Sí del dueño)

1. Commit del árbol de trabajo actual de IKARO y alta de P-71.
2. Contrato `kerbero.manifest/v1` y fixtures compartidos.
3. IKARO: importador, libro de ingesta y origen `kerbero`.
4. IKARO: intención «proyecto», lo más reciente primero, plantilla.
5. Kerbero: exportación opcional (preferencias, opt-in, hook y barrido).
6. Olvido y silenciado; digest opcional.
7. Más adelante: transporte HTTP o ikaro-node (F5), resumen LLM y lectura de vuelta por MCP de solo lectura.
