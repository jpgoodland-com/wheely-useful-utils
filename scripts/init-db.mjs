import { DynamoDBClient, CreateTableCommand, DescribeTableCommand, ListTablesCommand, UpdateTableCommand } from "@aws-sdk/client-dynamodb";

const endpoint = process.env.DYNAMODB_ENDPOINT || 'http://localhost:8000';

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'us-east-1',
  endpoint,
  credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID || "fakeMyKeyId",
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "fakeSecretAccessKey",
  }
});

const TableNames = {
  Users: "WheelApp_Users",
  Wheels: "WheelApp_Wheels",
  CoinFlip: "WheelApp_CoinFlip",
  CapacityPlans: "WheelApp_CapacityPlans",
  Audit: "WheelApp_Audit",
  Orgs: "WheelApp_Orgs",
  Access: "WheelApp_Access",
  Metrics: "WheelApp_Metrics",
};

// DynamoDB Local takes a few seconds to accept connections after its
// container starts, so retry the first call instead of sleeping up front.
async function listTables(attempts = Number(process.env.INIT_DB_ATTEMPTS) || 15, delayMs = 1000) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.send(new ListTablesCommand({}));
    } catch (err) {
      if (attempt >= attempts) throw err;
      console.log(`Waiting for DynamoDB at ${endpoint} (${attempt}/${attempts})...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function init() {
  const { TableNames: existingTables } = await listTables();

  if (!existingTables.includes(TableNames.Users)) {
    console.log(`Creating ${TableNames.Users}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.Users,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" },
        { AttributeName: "EmailOrUsername", AttributeType: "S" } // For LSI/GSI if we want fast lookup, but we can just use PK=USER#email
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" } // PK: USER#<email_or_something> 
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "EmailOrUsernameIndex",
          KeySchema: [
            { AttributeName: "EmailOrUsername", KeyType: "HASH" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }

  if (!existingTables.includes(TableNames.Wheels)) {
    console.log(`Creating ${TableNames.Wheels}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.Wheels,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" }, // WHEEL#<id>
        { AttributeName: "ownerId", AttributeType: "S" }, // M4: for OwnerIdIndex GSI
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" }
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "OwnerIdIndex",
          KeySchema: [
            { AttributeName: "ownerId", KeyType: "HASH" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }

  if (!existingTables.includes(TableNames.CoinFlip)) {
    console.log(`Creating ${TableNames.CoinFlip}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.CoinFlip,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" }, // COINCFG#<id> | COINPREFS#<userId> | COINFLIP#HISTORY#<userId>
        { AttributeName: "ownerId", AttributeType: "S" }, // OwnerIdIndex: coins a user owns (COINCFG# items only)
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" }
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "OwnerIdIndex",
          KeySchema: [
            { AttributeName: "ownerId", KeyType: "HASH" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }

  if (!existingTables.includes(TableNames.CapacityPlans)) {
    console.log(`Creating ${TableNames.CapacityPlans}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.CapacityPlans,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" }, // PLAN#<id> | PLANACCESS#<planId>#<userId> | PLANAVAIL#<planId>#<memberId> | PLANQUOTA#<userId>
        { AttributeName: "userId", AttributeType: "S" }, // only set on PLANACCESS items (sparse UserIdIndex)
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" }
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "UserIdIndex",
          KeySchema: [
            { AttributeName: "userId", KeyType: "HASH" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }

  if (!existingTables.includes(TableNames.Audit)) {
    console.log(`Creating ${TableNames.Audit}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.Audit,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" }, // AUDIT#<ts>#<random>, append-only
        { AttributeName: "scope", AttributeType: "S" }, // "platform" | "user#<userId>"
        { AttributeName: "ts", AttributeType: "S" }, // ISO timestamp + random suffix
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" }
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "ScopeIndex",
          KeySchema: [
            { AttributeName: "scope", KeyType: "HASH" },
            { AttributeName: "ts", KeyType: "RANGE" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }

  if (!existingTables.includes(TableNames.Orgs)) {
    console.log(`Creating ${TableNames.Orgs}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.Orgs,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" }, // ORG#<id> | ORGMEMBER#<org>#<user> | ORGINVITE#<hash> | ...
        { AttributeName: "orgId", AttributeType: "S" }, // on every org-scoped item (OrgIdIndex)
        { AttributeName: "userId", AttributeType: "S" }, // only on user-linked items (sparse OrgUserIndex)
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" }
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "OrgIdIndex",
          KeySchema: [
            { AttributeName: "orgId", KeyType: "HASH" },
            { AttributeName: "PK", KeyType: "RANGE" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        },
        {
          IndexName: "OrgUserIndex",
          KeySchema: [
            { AttributeName: "userId", KeyType: "HASH" },
            { AttributeName: "PK", KeyType: "RANGE" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }

  if (!existingTables.includes(TableNames.Access)) {
    console.log(`Creating ${TableNames.Access}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.Access,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" }, // GRANT#<type>#<assetId>#<principalKey>
        { AttributeName: "principalKey", AttributeType: "S" }, // USER#u | TEAM#t | ORG#o | ORGHOME#o
        { AttributeName: "assetKey", AttributeType: "S" }, // <type>#<assetId>
        { AttributeName: "ownerOrgKey", AttributeType: "S" }, // <ownerId>#<orgId>, only on org/team grants of personal assets
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" }
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "PrincipalIndex",
          KeySchema: [
            { AttributeName: "principalKey", KeyType: "HASH" },
            { AttributeName: "assetKey", KeyType: "RANGE" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        },
        {
          IndexName: "OwnerOrgIndex",
          KeySchema: [
            { AttributeName: "ownerOrgKey", KeyType: "HASH" },
            { AttributeName: "PK", KeyType: "RANGE" }
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
        }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }
  if (!existingTables.includes(TableNames.Metrics)) {
    console.log(`Creating ${TableNames.Metrics}...`);
    await client.send(new CreateTableCommand({
      TableName: TableNames.Metrics,
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" }, // DAY#<day> | ACTIVE#<day>#<feature>#<hmac> (no GSI)
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" }
      ],
      ProvisionedThroughput: {
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      }
    }));
  }


  // Indexes added after a table was first created (Terraform adds them in place).
  await ensureIndex(TableNames.CoinFlip, "OwnerIdIndex", "ownerId");

  console.log("Database initialized.");
}

/** Add a hash-only, ALL-projection GSI to an existing table if it's missing. */
async function ensureIndex(TableName, IndexName, attribute) {
  const { Table } = await client.send(new DescribeTableCommand({ TableName }));
  if ((Table.GlobalSecondaryIndexes || []).some((i) => i.IndexName === IndexName)) return;
  console.log(`Adding ${IndexName} to ${TableName}...`);
  await client.send(new UpdateTableCommand({
    TableName,
    AttributeDefinitions: [{ AttributeName: attribute, AttributeType: "S" }],
    GlobalSecondaryIndexUpdates: [{
      Create: {
        IndexName,
        KeySchema: [{ AttributeName: attribute, KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    }],
  }));
}

// Exit non-zero on failure so docker compose's service_completed_successfully
// (and anything else waiting on this script) sees it.
init().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
