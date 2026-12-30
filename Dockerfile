FROM node:20-slim

RUN apt-get update && \
    apt-get install -y \
      tini \
      libreoffice-writer \
      fonts-dejavu fonts-liberation && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# HOME/profile graváveis e explícitos para o LibreOffice (evita falha ao criar perfil)
ENV HOME=/tmp

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY index.js convert.js ./

EXPOSE 3001

# tini recolhe os processos zumbis do LibreOffice. Sem ele o Node é o PID 1 e
# não recolhe os órfãos, que se acumulam até o soffice não conseguir criar thread
# ("osl::Thread::create failed"). -g repassa o sinal de parada do Railway ao
# Node, não só ao shell.
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
# O laço sobe o Node de novo quando ele sai (botão "Reiniciar" do CRM ou queda).
CMD ["sh", "-c", "while true; do node index.js; echo \"[SUPERVISOR] node saiu com $?; subindo de novo em 2s\"; sleep 2; done"]
