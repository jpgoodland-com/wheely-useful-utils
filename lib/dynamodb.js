import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'us-east-1',
  ...(process.env.DYNAMODB_ENDPOINT
    ? { endpoint: process.env.DYNAMODB_ENDPOINT }
    : {}),
  // For local dynamodb, dummy credentials can be passed in env vars
  ...(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? {
        credentials: {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        },
      }
    : {})
});

export const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});

export const TableNames = {
  Users: "WheelApp_Users",
  Wheels: "WheelApp_Wheels",
  CoinFlip: "WheelApp_CoinFlip",
  CapacityPlans: "WheelApp_CapacityPlans",
  Audit: "WheelApp_Audit",
  Orgs: "WheelApp_Orgs",
  Access: "WheelApp_Access",
  Metrics: "WheelApp_Metrics",
};
