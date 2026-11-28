# CompactaMP4 — Compressor Inteligente de Vídeos MP4

Ferramenta local 100% funcional para comprimir vídeos MP4 com **precisão de tamanho alvo em MB** (por exemplo, reduzir um vídeo de **100 MB para ≤ 20 MB**), usando codificação **FFmpeg 2-Pass real** com otimização inteligente de bitrate, resolução e áudio.

## Recursos

- **Tamanho Alvo Exato (MB)**: Informe qualquer tamanho desejado (ex: `20 MB`, `16 MB` para WhatsApp, `8 MB` para Discord, `25 MB` para E-mail) e o motor 2-Pass calcula a taxa de bits exata — com proteção automática contra excesso de tamanho.
- **Modo Porcentagem (%)**: Reduza o arquivo por percentual (ex: `-80%` transforma 100 MB em 20 MB).
- **Modo Qualidade Constante (CRF)**: Comprima focando em qualidade visual constante.
- **Otimização Inteligente**: Ajusta automaticamente resolução, taxa de áudio e FPS quando necessário para evitar pixelização em compressões fortes.
- **H.264 e H.265 (HEVC)**: Suporte a MP4 universal (`libx264`) e alta eficiência (`libx265`), sempre com `+faststart` para reprodução instantânea na web e celulares.
- **Interface Web Moderna + Linha de Comando (CLI)**: Prévia de vídeo antes e depois (inclusive lado a lado sincronizado), barra de progresso em tempo real via SSE, cancelamento imediato e histórico da sessão.
- **100% Local e Privado**: Zero dependências externas de npm, zero envio para servidores na nuvem.

## Como Usar

### Opção 1: Interface Web (Recomendado)
1. Dê um duplo clique em **`iniciar.bat`** (ou execute `node server.js` no terminal).
2. O navegador abrirá automaticamente em **http://127.0.0.1:3456**.
3. Arraste seu arquivo `.mp4`, escolha o tamanho alvo em MB (ex: `20 MB`) e clique em **Comprimir Vídeo**.

### Opção 2: Linha de Comando (CLI)
```powershell
# Exemplo: comprimir um vídeo de 100 MB para no máximo 20 MB
node cli.js meu_video.mp4 --alvo 20

# Reduzir 80% do tamanho original usando H.265
node cli.js meu_video.mp4 --reducao 80 --codec h265

# Definir arquivo de saída e resolução
node cli.js meu_video.mp4 -t 16 --resolucao 720 -o video_whatsapp.mp4
```

## Requisitos
- **Node.js 18+**
- **FFmpeg + FFprobe** instalados no `PATH`

## Executar Testes Automatizados
```powershell
npm test
```
