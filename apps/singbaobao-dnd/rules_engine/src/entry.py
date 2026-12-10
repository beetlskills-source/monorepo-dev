from urllib.parse import parse_qs, urlparse
from workers import WorkerEntrypoint, asgi, Response
from rules_api import app
from game_session import GameSession


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        upgrade = request.headers.get("Upgrade")
        if upgrade and upgrade.lower() == "websocket":
            parsed = urlparse(request.url)
            qs = parse_qs(parsed.query)
            game_id = (qs.get("game_id") or [""])[0].strip().upper()
            if not game_id:
                return Response("Missing game_id for WebSocket connection", status=400)
            stub = self.env.GAME_SESSIONS.getByName(game_id)
            return await stub.fetch(request)

        return await asgi.fetch(app, request, self.env, self.ctx)