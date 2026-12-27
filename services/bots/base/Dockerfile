FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

WORKDIR /usr/src/app

RUN npm install --ignore-scripts -g pm2

COPY --chown=node:node "./contracts" "./contracts"
COPY --chown=node:node "./eslint-config" "./eslint-config"
COPY --chown=node:node "./prettier-config" "./prettier-config"
COPY --chown=node:node "./tsconfig" "./tsconfig"
COPY --chown=node:node "./.yarn" "./.yarn"
COPY --chown=node:node [ ".yarnrc.yml", ".nvmrc", ".eslintignore", "package.json", "yarn.lock", "./" ]

RUN yarn set version 4.5.1 && \
    yarn --version && \
    node --version && \
    cd contracts && \
    yarn workspaces focus && \
    yarn build && \
    chown -R node:node .

USER node
WORKDIR /usr/src/app/contracts
ENTRYPOINT [ "yarn" ]

LABEL org.opencontainers.image.source=https://github.com/kleros/kleros-v2
LABEL org.opencontainers.image.title="Kleros v2 Bots"
LABEL org.opencontainers.image.description="Bots for the Kleros v2 arbitration protocol."
LABEL org.opencontainers.image.licenses=MIT
