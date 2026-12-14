import { task, logger } from "@trigger.dev/sdk";

export const helloWorldTask = task({
  id: "hello-world",
  run: async (payload: { message?: string } = {}) => {
    const text = payload.message ?? "Hello from Substack Automation!";
    logger.info("Executing helloWorldTask", { message: text });
    return {
      success: true,
      message: text,
      timestamp: new Date().toISOString(),
    };
  },
});
